/**
 * Argument templates of a configured engine: JSON data whose strings may name
 * the request's `{query}`, `{limit}` and `{recency}`.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, parseSearchQuery } from "../search/query";
import type { SearchParams } from "../search/types";
import { clampNumResults } from "../search/utils";
import type { McpSearchEngine } from "./engines";

/** An argument value: JSON data whose strings may name request placeholders. */
export type ArgTemplate =
	| string
	| number
	| boolean
	| null
	| readonly ArgTemplate[]
	| { readonly [key: string]: ArgTemplate };

/** Placeholders an argument may name; `{query}` may also sit inside a longer string. */
const PLACEHOLDERS: readonly string[] = ["query", "limit", "recency"];
const PLACEHOLDER = /\{([A-Za-z_]\w*)\}/g;
/** Argument names travel as JSON keys, so more than identifiers will do. */
const ARGUMENT_NAME = /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const MAX_ARG_DEPTH = 4;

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
			if (!PLACEHOLDERS.includes(name)) {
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
	if (isRecord(value)) {
		for (const [key, entry] of Object.entries(value)) {
			checkArg(entry, `${where}.${key}`, false, depth + 1, problems, usage);
		}
		return;
	}
	problems.push(`${where} must be JSON data (string, number, boolean, null, list or object)`);
}

/** Reads an engine's `args`; whatever it reports in `problems` leaves the engine out. */
export function parseArgs(raw: unknown, where: string, problems: string[]): Record<string, ArgTemplate> {
	const args: Record<string, ArgTemplate> = {};
	if (!isRecord(raw)) {
		problems.push(`${where} must be an object mapping the tool's keyword arguments to values`);
		return args;
	}
	const usage = { query: false };
	for (const [name, value] of Object.entries(raw)) {
		if (!ARGUMENT_NAME.test(name)) {
			problems.push(`${where}.${name}: argument names must match ${ARGUMENT_NAME.source}`);
			continue;
		}
		checkArg(value, `${where}.${name}`, true, 1, problems, usage);
		args[name] = value as ArgTemplate;
	}
	if (!usage.query) problems.push(`${where} must pass the search text through a {query} placeholder`);
	return args;
}

/** Request values the argument placeholders resolve to. */
interface ArgValues {
	query: string;
	limit: number;
	recency: SearchParams["recency"];
}

function renderArg(template: ArgTemplate, values: ArgValues): unknown {
	if (typeof template === "string") {
		if (template === "{limit}") return values.limit;
		if (template === "{recency}") return values.recency;
		return template.replaceAll("{query}", () => values.query);
	}
	if (Array.isArray(template)) return template.map(entry => renderArg(entry, values));
	if (template !== null && typeof template === "object") {
		return Object.fromEntries(Object.entries(template).map(([key, entry]) => [key, renderArg(entry, values)]));
	}
	return template;
}

/** The tool arguments for a request, and the number of results to keep. */
export function renderToolArgs(
	engine: McpSearchEngine,
	params: SearchParams,
): { args: Record<string, unknown>; numResults: number } {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	// The engine's operator syntax is unknown: send terms and phrases, and let the
	// pipeline's constraint pass enforce site:/date/filetype on what comes back.
	const query = parsed.hasDirectives ? formatQuery(parsed, { phrases: true }) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, Math.min(10, engine.maxResults), engine.maxResults),
	);
	const values: ArgValues = { query, limit: numResults, recency: params.recency };
	const args = Object.fromEntries(
		Object.entries(engine.args).map(([name, template]) => [name, renderArg(template, values)]),
	);
	return { args, numResults };
}
