/**
 * The declared result shape of a configured engine, the only thing read back
 * from its tool: a hit array (top level or one top-level field, possibly JSON
 * text) or `key: value` text records.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import { dateToAgeSeconds } from "../search/utils";
import { asRecord, httpUrl, pushUnique } from "../search/values";
import type { McpSearchEngine } from "./engines";
import { parseJson } from "./wire";

/** How the tool's result carries its hits. */
type ResultFormat = "json" | "records";

export interface ResultShape {
	/**
	 * `json`: the result (or JSON text it holds) is an array of hit objects, or
	 * an object whose {@link path} field is. `records`: the result is text of
	 * blank-line-separated `key: value` blocks, one per hit.
	 */
	format: ResultFormat;
	/** Top-level field holding the hit array (`json` only); absent means the result is the array. */
	path?: string;
	title: string;
	url: string;
	snippet: string;
	date?: string;
	/** Top-level field holding a synthesized answer (`json` only). */
	answer?: string;
}

const MAX_TEXT_CHARS = 4_000;
/** A result field name; read through property access, never evaluated. */
const FIELD = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const RESULT_KEYS = new Set(["format", "path", "title", "url", "snippet", "date", "answer"]);

function field(value: unknown, where: string, fallback: string, problems: string[]): string {
	if (value === undefined) return fallback;
	if (typeof value === "string" && FIELD.test(value)) return value;
	problems.push(`${where} must be a field name matching ${FIELD.source}`);
	return fallback;
}

function optionalField(value: unknown, where: string, problems: string[]): string | undefined {
	return value === undefined ? undefined : field(value, where, "", problems) || undefined;
}

/** Reads an engine's `results`; whatever it reports in `problems` leaves the engine out. */
export function parseResults(raw: unknown, where: string, problems: string[]): ResultShape {
	const spec = raw === undefined ? {} : raw;
	if (!isRecord(spec)) {
		problems.push(`${where} must be an object`);
		return { format: "json", title: "title", url: "url", snippet: "snippet" };
	}
	for (const key of Object.keys(spec)) {
		if (!RESULT_KEYS.has(key)) problems.push(`${where}.${key} is not a known key (${[...RESULT_KEYS].join(", ")})`);
	}
	let format: ResultFormat = "json";
	if (spec.format !== undefined) {
		if (spec.format === "json" || spec.format === "records") format = spec.format;
		else problems.push(`${where}.format must be "json" or "records"`);
	}
	const results: ResultShape = {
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

/** The JSON object or array `text` holds, or `undefined` when it is anything else (prose included). */
export function decodeJsonText(text: string): unknown {
	const trimmed = text.trim();
	return trimmed.startsWith("{") || trimmed.startsWith("[") ? parseJson(trimmed) : undefined;
}

/** A text field without HTML or JATS markup, on one line and cut to `maxLength`. */
export function plainText(value: unknown, maxLength = MAX_TEXT_CHARS): string | undefined {
	if (typeof value !== "string") return undefined;
	const collapsed = value
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return undefined;
	return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength - 1)}…`;
}

/**
 * Hits in `key: value` text records: blank lines separate records, and an
 * indented line continues the previous value. Quoted scalars lose their quotes.
 */
function parseTextRecords(value: string): Record<string, string>[] {
	const records: Record<string, string>[] = [];
	for (const block of value.split(/\n\s*\n/)) {
		const record: Record<string, string> = {};
		let last: string | undefined;
		for (const line of block.split("\n")) {
			if (!line.trim()) continue;
			if (/^\s/.test(line) && last !== undefined) {
				record[last] = `${record[last]} ${line.trim()}`;
				continue;
			}
			const match = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
			if (!match) continue;
			last = match[1];
			record[last] = match[2].trim().replace(/^"(.*)"$/, "$1");
		}
		if (Object.keys(record).length > 0) records.push(record);
	}
	return records;
}

/** The engine's hit list, or the provider error the result's shape amounts to. */
function hitsOf(
	engine: McpSearchEngine,
	value: unknown,
	clean: (text: string) => string,
): { hits: readonly unknown[]; root: unknown } {
	const failure = (detail: string) => new SearchProviderError(engine.id, `${engine.label} ${detail}`, 502);
	if (engine.results.format === "records") {
		if (typeof value !== "string") throw failure("returned structured data where text records were configured");
		return { hits: parseTextRecords(value), root: value };
	}
	const root = typeof value === "string" ? (decodeJsonText(value) ?? value) : value;
	if (typeof root === "string") {
		throw failure(`returned text instead of a result list: ${clean(root).trim().slice(0, 300)}`);
	}
	const record = asRecord(root);
	const list = engine.results.path === undefined ? root : record?.[engine.results.path];
	if (Array.isArray(list)) return { hits: list, root };
	const reported = [record?.error, asRecord(record?.error)?.message].find(entry => plainText(entry) !== undefined);
	const upstream = typeof reported === "string" ? plainText(clean(reported), 300) : undefined;
	if (upstream) throw failure(`failed: ${upstream}`);
	throw failure(
		engine.results.path === undefined
			? "returned no result list; set results.path to the field holding it"
			: `returned no result list in field "${engine.results.path}"`,
	);
}

/**
 * Reads a tool's result the way the engine declares it. `clean` is applied to
 * upstream text before it is shortened for an error message.
 */
export function normalizeToolResult(
	engine: McpSearchEngine,
	value: unknown,
	numResults: number,
	clean: (text: string) => string,
): SearchResponse {
	const { hits, root } = hitsOf(engine, value, clean);
	const { title: titleField, url: urlField, snippet: snippetField, date: dateField } = engine.results;
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of hits) {
		if (sources.length >= numResults) break;
		const hit = asRecord(entry);
		if (!hit) continue;
		const url = httpUrl(hit[urlField]);
		if (!url) continue;
		const publishedDate = dateField ? plainText(hit[dateField], 100) : undefined;
		pushUnique(sources, seen, {
			title: plainText(hit[titleField], 300) ?? new URL(url).hostname,
			url,
			snippet: plainText(hit[snippetField], 1_000),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}
	const answer = engine.results.answer ? plainText(asRecord(root)?.[engine.results.answer]) : undefined;
	if (sources.length === 0 && !answer) {
		throw new SearchProviderError(engine.id, `${engine.label} returned no results.`, 204);
	}
	return { provider: engine.id, answer, sources, authMode: "mcp" };
}
