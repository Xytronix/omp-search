/**
 * The user's own MCP search engines (`providers.mcpSearch` in omp's user config).
 *
 * Each entry turns one tool of an MCP server into a search provider: `url` or
 * `command` says where the server is, `args` how the tool is called and
 * `results` how its answer is read. Entries are checked when the extension
 * loads, so a typo is reported then instead of surfacing mid-search.
 *
 * Secrets never stand in the config: a header or a variable of the server's
 * process names the environment variable that holds it.
 */
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { SEARCH_LABELS } from "../search/types";
import { PAPER_SOURCE_IDS } from "../providers/papers/types";
import { TREG_PAID_SEARCHES } from "../providers/treg-paid";
import { type ArgTemplate, parseArgs } from "./arguments";
import { parseResults, type ResultShape } from "./results";

/** A value taken from the environment variable `variable`. */
export interface EnvReference {
	/** The header, or the variable of the server's process, that gets the value. */
	name: string;
	variable: string;
	/** Word before the value in a header, such as `Bearer`. */
	scheme?: string;
}

export type McpServer =
	| { transport: "http"; url: string; headers: readonly EnvReference[] }
	/** `command` is the program and its arguments; no shell reads it. */
	| { transport: "stdio"; command: readonly [string, ...string[]]; env: readonly EnvReference[] };

export interface McpSearchEngine {
	id: string;
	label: string;
	description?: string;
	server: McpServer;
	tool: string;
	args: Readonly<Record<string, ArgTemplate>>;
	results: ResultShape;
	maxResults: number;
}

const SETTING = "providers.mcpSearch";
const ENGINE_KEYS = [
	"label",
	"description",
	"url",
	"headers",
	"command",
	"env",
	"tool",
	"args",
	"results",
	"maxResults",
];
const ENGINE_ID = /^[a-z][a-z0-9-]{0,31}$/;
/**
 * Ids an engine may not take: this extension's own providers and the ids omp
 * reads as choices. omp itself refuses the ids of its built-in engines.
 */
const RESERVED_IDS: ReadonlySet<string> = new Set([
	...Object.keys(SEARCH_LABELS), ...PAPER_SOURCE_IDS, ...TREG_PAID_SEARCHES.keys(), "auto", "none", "web", "hosted",
]);

const DEFAULT_MAX_RESULTS = 10;
const MAX_RESULTS_CEILING = 50;
const MAX_LABEL_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 200;

const MAX_URL_CHARS = 2_048;
const MAX_COMMAND_PARTS = 64;
const MAX_COMMAND_PART_CHARS = 4_096;
const MAX_REFERENCES = 32;

const TOOL_NAME = /^[A-Za-z0-9_./-]{1,128}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const REFERENCE = /^(?:([A-Za-z][A-Za-z-]{0,19}) )?\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;
/** Headers the transport or the HTTP client sets itself. */
const OWN_HEADERS =
	/^(?:accept|accept-encoding|connection|content-.*|expect|host|keep-alive|last-event-id|mcp-.*|proxy-.*|te|trailer|transfer-encoding|upgrade)$/i;

/** Value of an environment variable; unset, blank and inherited members of `Bun.env` count as missing. */
export function envValue(name: string): string | undefined {
	const value: unknown = Bun.env[name];
	return typeof value === "string" && value.trim() ? value : undefined;
}

export function isLoopback(hostname: string): boolean {
	return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d+){3}$/.test(hostname);
}

function parseReferences(raw: unknown, where: string, kind: "header" | "env", problems: string[]): EnvReference[] {
	if (raw === undefined) return [];
	if (!isRecord(raw)) {
		problems.push(`${where} must be an object`);
		return [];
	}
	const entries = Object.entries(raw);
	if (entries.length > MAX_REFERENCES) problems.push(`${where} holds more than ${MAX_REFERENCES} entries`);
	const references: EnvReference[] = [];
	const seen = new Set<string>();
	for (const [name, value] of entries) {
		if (!(kind === "header" ? HEADER_NAME : VARIABLE_NAME).test(name)) {
			problems.push(`${where} has an entry whose name is not a valid ${kind === "header" ? "header" : "variable"} name`);
			continue;
		}
		if (kind === "header") {
			if (OWN_HEADERS.test(name)) problems.push(`${where}.${name} is set by the transport and cannot be configured`);
			if (seen.has(name.toLowerCase())) problems.push(`${where}.${name} is given twice`);
			seen.add(name.toLowerCase());
		}
		const match = typeof value === "string" ? REFERENCE.exec(value) : null;
		if (!match || (kind === "env" && match[1] !== undefined)) {
			// The value may be a pasted secret, so it is not repeated here.
			problems.push(
				kind === "header"
					? `${where}.${name} must name an environment variable, as "\${NAME}" or "Bearer \${NAME}"`
					: `${where}.${name} must name an environment variable, as "\${NAME}"`,
			);
			continue;
		}
		references.push({ name, variable: match[2]!, scheme: match[1] });
	}
	return references;
}

export function parseHttpServer(raw: Record<string, unknown>, where: string, problems: string[]): McpServer | undefined {
	if (raw.env !== undefined) problems.push(`${where}.env applies to a server started by command only`);
	const headers = parseReferences(raw.headers, `${where}.headers`, "header", problems);
	let url: URL | undefined;
	if (typeof raw.url === "string" && raw.url.length <= MAX_URL_CHARS) {
		try {
			url = new URL(raw.url);
		} catch {
			// Reported below.
		}
	}
	if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
		problems.push(`${where}.url must be an http or https address of at most ${MAX_URL_CHARS} characters`);
		return undefined;
	}
	if (url.username || url.password) {
		problems.push(`${where}.url must not hold credentials; put them in headers`);
	}
	if (headers.length > 0 && url.protocol === "http:" && !isLoopback(url.hostname)) {
		problems.push(`${where}.url must use https when headers are sent to another machine`);
	}
	url.hash = "";
	return { transport: "http", url: url.href, headers };
}

function parseStdioServer(raw: Record<string, unknown>, where: string, problems: string[]): McpServer | undefined {
	if (raw.headers !== undefined) problems.push(`${where}.headers applies to a server with a url only`);
	const env = parseReferences(raw.env, `${where}.env`, "env", problems);
	const { command } = raw;
	if (
		!Array.isArray(command) ||
		command.length === 0 ||
		command.length > MAX_COMMAND_PARTS ||
		!command.every(
			part => typeof part === "string" && part.length <= MAX_COMMAND_PART_CHARS && !part.includes("\0"),
		) ||
		!command[0].trim()
	) {
		problems.push(
			`${where}.command must be a list of strings, the program and then its arguments (at most ${MAX_COMMAND_PARTS})`,
		);
		return undefined;
	}
	// A relative path would name a file of whatever project omp was started in.
	if (/[\\/]/.test(command[0]) && !path.isAbsolute(command[0])) {
		problems.push(`${where}.command must start with a program name or an absolute path`);
	}
	if (command.some(part => /\$\{\w+\}/.test(part))) {
		problems.push(`${where}.command is used as written, without variables; pass them through env`);
	}
	return { transport: "stdio", command: command as [string, ...string[]], env };
}

function parseServer(raw: Record<string, unknown>, where: string, problems: string[]): McpServer | undefined {
	if ((raw.url === undefined) === (raw.command === undefined)) {
		problems.push(`${where} needs either url or command`);
		return undefined;
	}
	return raw.url === undefined ? parseStdioServer(raw, where, problems) : parseHttpServer(raw, where, problems);
}

function optionalText(value: unknown, where: string, maxChars: number, problems: string[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !value.trim() || value.includes("\n") || value.length > maxChars) {
		problems.push(`${where} must be a single-line string of at most ${maxChars} characters`);
		return undefined;
	}
	return value.trim();
}

function parseMaxResults(value: unknown, where: string, problems: string[]): number {
	if (value === undefined) return DEFAULT_MAX_RESULTS;
	if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_RESULTS_CEILING) return value;
	problems.push(`${where} must be an integer from 1 to ${MAX_RESULTS_CEILING}`);
	return DEFAULT_MAX_RESULTS;
}

function parseEngine(id: string, raw: unknown, problems: string[]): McpSearchEngine | undefined {
	const where = `${SETTING}.${id}`;
	const before = problems.length;
	if (!ENGINE_ID.test(id)) {
		problems.push(`${where}: id must match ${ENGINE_ID.source}`);
	} else if (RESERVED_IDS.has(id)) {
		problems.push(`${where}: id is taken`);
	}
	if (!isRecord(raw)) {
		problems.push(`${where} must be an object`);
		return undefined;
	}
	for (const key of Object.keys(raw)) {
		if (!ENGINE_KEYS.includes(key)) {
			problems.push(`${where}.${key} is not a known key (${ENGINE_KEYS.join(", ")})`);
		}
	}
	const { tool } = raw;
	const toolValid = typeof tool === "string" && TOOL_NAME.test(tool);
	if (!toolValid) problems.push(`${where}.tool must be a tool name matching ${TOOL_NAME.source}`);
	const server = parseServer(raw, where, problems);
	const args = parseArgs(raw.args, `${where}.args`, problems);
	const maxResults = parseMaxResults(raw.maxResults, `${where}.maxResults`, problems);
	const label = optionalText(raw.label, `${where}.label`, MAX_LABEL_CHARS, problems) ?? id;
	const description = optionalText(raw.description, `${where}.description`, MAX_DESCRIPTION_CHARS, problems);
	const results = parseResults(raw.results, `${where}.results`, problems);
	if (problems.length > before || !toolValid || !server) return undefined;
	return { id, label, description, server, tool, args, results, maxResults };
}

/**
 * Parse `providers.mcpSearch`, in configured order. A faulty entry is left out
 * and described in `problems`; the others stay usable.
 */
export function parseMcpSearchEngines(raw: unknown): { engines: McpSearchEngine[]; problems: string[] } {
	if (raw === undefined || raw === null) return { engines: [], problems: [] };
	if (!isRecord(raw)) return { engines: [], problems: [`${SETTING} must be an object mapping engine ids to engines`] };
	const problems: string[] = [];
	const engines = Object.entries(raw).flatMap(([id, spec]) => parseEngine(id, spec, problems) ?? []);
	return { engines, problems };
}
