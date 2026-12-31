/**
 * The user's own gateway search engines (`providers.gatewaySearch` in omp's
 * user config).
 *
 * Each entry turns one tool on the Bifrost MCP gateway into a search provider:
 * the call is a template over the request (`{query}`, `{limit}`, `{recency}`),
 * the result a declared shape the normalizer reads.
 *
 * Everything here is checked when the extension loads, so a typo is reported
 * then instead of surfacing mid-search. The server, tool and argument names land
 * verbatim in the Starlark snippet the gateway runs, which is why they are held
 * to identifier syntax. Whether the gateway really serves the tool is checked
 * before the engine's first search.
 */
import { SEARCH_LABELS } from "../search/types";

/** How the tool's decoded result carries its hits. */
type GatewayEngineFormat = "json" | "records";

interface GatewayEngineResults {
	/**
	 * `json`: the result (or JSON text it holds) is an array of hit objects, or
	 * an object whose {@link path} field is. `records`: the result is text of
	 * blank-line-separated `key: value` blocks, one per hit.
	 */
	format: GatewayEngineFormat;
	/** Top-level field holding the hit array (`json` only); absent means the result is the array. */
	path?: string;
	title: string;
	url: string;
	snippet: string;
	date?: string;
	/** Top-level field holding a synthesized answer (`json` only). */
	answer?: string;
}

/** An argument value: JSON data whose strings may name request placeholders. */
export type GatewayArgTemplate =
	| string
	| number
	| boolean
	| null
	| readonly GatewayArgTemplate[]
	| { readonly [key: string]: GatewayArgTemplate };

export interface GatewaySearchEngine {
	id: string;
	label: string;
	description?: string;
	server: string;
	tool: string;
	args: Readonly<Record<string, GatewayArgTemplate>>;
	results: GatewayEngineResults;
	maxResults: number;
}

/** Placeholders an argument may name; `{query}` may also sit inside a longer string. */
const GATEWAY_ARG_PLACEHOLDERS = ["query", "limit", "recency"] as const;

const GATEWAY_ENGINE_DEFAULT_MAX_RESULTS = 10;
const MAX_RESULTS_CEILING = 50;
const MAX_ARG_DEPTH = 4;
const MAX_LABEL_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 200;

const ENGINE_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Starlark identifier: server, tool and keyword names are spliced into the snippet unquoted. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A result field name; read through property access, never evaluated. */
const FIELD = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g;

const ENGINE_KEYS = new Set(["label", "description", "server", "tool", "args", "results", "maxResults"]);
const RESULT_KEYS = new Set(["format", "path", "title", "url", "snippet", "date", "answer"]);

/**
 * Ids an engine may not take: this extension's own providers and the ids omp
 * reads as choices. omp itself refuses the ids of its built-in engines.
 */
const RESERVED_IDS: ReadonlySet<string> = new Set([...Object.keys(SEARCH_LABELS), "auto", "none", "web", "hosted"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks one argument template, collecting problems and whether it reads `{query}`. */
function checkArg(
	value: unknown,
	where: string,
	topLevel: boolean,
	depth: number,
	problems: string[],
	usage: { query: boolean },
): void {
	if (depth > MAX_ARG_DEPTH) {
		problems.push(`${where} nests deeper than ${MAX_ARG_DEPTH} levels`);
		return;
	}
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) problems.push(`${where} must be a finite number`);
		return;
	}
	if (typeof value === "string") {
		for (const match of value.matchAll(PLACEHOLDER)) {
			const name = match[1];
			if (!(GATEWAY_ARG_PLACEHOLDERS as readonly string[]).includes(name)) {
				problems.push(`${where} names unknown placeholder {${name}} (known: {query}, {limit}, {recency})`);
			} else if (name === "query") {
				usage.query = true;
			} else if (value !== `{${name}}`) {
				problems.push(`${where}: {${name}} must be the whole value, not part of a string`);
			} else if (name === "recency" && !topLevel) {
				problems.push(`${where}: {recency} is only allowed as a top-level argument, which is omitted when unset`);
			}
		}
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((entry, index) => checkArg(entry, `${where}[${index}]`, false, depth + 1, problems, usage));
		return;
	}
	if (isPlainRecord(value)) {
		for (const [key, entry] of Object.entries(value)) {
			checkArg(entry, `${where}.${key}`, false, depth + 1, problems, usage);
		}
		return;
	}
	problems.push(`${where} must be JSON data (string, number, boolean, null, list or object)`);
}

function optionalText(value: unknown, where: string, maxChars: number, problems: string[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim() || value.includes("\n") || value.length > maxChars) {
		problems.push(`${where} must be a single-line string of at most ${maxChars} characters`);
		return undefined;
	}
	return value.trim();
}

function field(value: unknown, where: string, fallback: string, problems: string[]): string {
	if (value === undefined) return fallback;
	if (typeof value === "string" && FIELD.test(value)) return value;
	problems.push(`${where} must be a field name matching ${FIELD.source}`);
	return fallback;
}

function optionalField(value: unknown, where: string, problems: string[]): string | undefined {
	return value === undefined ? undefined : field(value, where, "", problems) || undefined;
}

function parseResults(raw: unknown, where: string, problems: string[]): GatewayEngineResults {
	const spec = raw === undefined ? {} : raw;
	if (!isPlainRecord(spec)) {
		problems.push(`${where} must be an object`);
		return { format: "json", title: "title", url: "url", snippet: "snippet" };
	}
	for (const key of Object.keys(spec)) {
		if (!RESULT_KEYS.has(key)) problems.push(`${where}.${key} is not a known key (${[...RESULT_KEYS].join(", ")})`);
	}
	let format: GatewayEngineFormat = "json";
	if (spec.format !== undefined) {
		if (spec.format === "json" || spec.format === "records") format = spec.format;
		else problems.push(`${where}.format must be "json" or "records"`);
	}
	const results: GatewayEngineResults = {
		format,
		path: optionalField(spec.path, `${where}.path`, problems),
		title: field(spec.title, `${where}.title`, "title", problems),
		url: field(spec.url, `${where}.url`, "url", problems),
		snippet: field(spec.snippet, `${where}.snippet`, "snippet", problems),
		date: optionalField(spec.date, `${where}.date`, problems),
		answer: optionalField(spec.answer, `${where}.answer`, problems),
	};
	if (format === "records" && (results.path !== undefined || results.answer !== undefined)) {
		problems.push(`${where}: path and answer apply to the json format only`);
	}
	return results;
}

function parseEngine(id: string, raw: unknown, problems: string[]): GatewaySearchEngine | undefined {
	const where = `providers.gatewaySearch.${id}`;
	const before = problems.length;
	if (!ENGINE_ID.test(id)) {
		problems.push(`${where}: id must match ${ENGINE_ID.source}`);
	} else if (RESERVED_IDS.has(id)) {
		problems.push(`${where}: id is taken`);
	}
	if (!isPlainRecord(raw)) {
		problems.push(`${where} must be an object`);
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!ENGINE_KEYS.has(key)) problems.push(`${where}.${key} is not a known key (${[...ENGINE_KEYS].join(", ")})`);
	}
	const server = raw.server;
	const tool = raw.tool;
	if (typeof server !== "string" || !IDENTIFIER.test(server)) {
		problems.push(`${where}.server must be a gateway server name matching ${IDENTIFIER.source}`);
	}
	if (typeof tool !== "string" || !IDENTIFIER.test(tool)) {
		problems.push(`${where}.tool must be a tool name matching ${IDENTIFIER.source}`);
	}

	const args: Record<string, GatewayArgTemplate> = {};
	if (!isPlainRecord(raw.args)) {
		problems.push(`${where}.args must be an object mapping the tool's keyword arguments to values`);
	} else {
		const usage = { query: false };
		for (const [name, value] of Object.entries(raw.args)) {
			if (!IDENTIFIER.test(name)) {
				problems.push(`${where}.args.${name}: argument names must match ${IDENTIFIER.source}`);
				continue;
			}
			checkArg(value, `${where}.args.${name}`, true, 1, problems, usage);
			args[name] = value as GatewayArgTemplate;
		}
		if (!usage.query) problems.push(`${where}.args must pass the search text through a {query} placeholder`);
	}

	let maxResults = GATEWAY_ENGINE_DEFAULT_MAX_RESULTS;
	if (raw.maxResults !== undefined) {
		const value = raw.maxResults;
		if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_RESULTS_CEILING) {
			maxResults = value;
		} else {
			problems.push(`${where}.maxResults must be an integer from 1 to ${MAX_RESULTS_CEILING}`);
		}
	}

	const label = optionalText(raw.label, `${where}.label`, MAX_LABEL_CHARS, problems) ?? id;
	const description = optionalText(raw.description, `${where}.description`, MAX_DESCRIPTION_CHARS, problems);
	const results = parseResults(raw.results, `${where}.results`, problems);
	if (problems.length > before) return undefined;
	return {
		id,
		label,
		description,
		server: server as string,
		tool: tool as string,
		args,
		results,
		maxResults,
	};
}

/**
 * Parse `providers.gatewaySearch` into engines, in configured order. A faulty
 * entry is left out and described in `problems`; the others stay usable.
 */
export function parseGatewaySearchEngines(raw: unknown): { engines: GatewaySearchEngine[]; problems: string[] } {
	if (raw === undefined || raw === null) return { engines: [], problems: [] };
	if (!isPlainRecord(raw)) {
		return { engines: [], problems: ["providers.gatewaySearch must be an object mapping engine ids to engines"] };
	}
	const problems: string[] = [];
	const engines = Object.entries(raw).flatMap(([id, spec]) => parseEngine(id, spec, problems) ?? []);
	return { engines, problems };
}
