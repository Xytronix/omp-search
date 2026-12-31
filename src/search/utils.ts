import { readBoundedBody } from "@oh-my-pi/pi-utils";
import { formatQuery, type QuerySyntax, type StructuredQuery } from "./query";
import { SEARCH_LABELS, SearchProviderError } from "./types";

/** Calculate age in seconds from an ISO date string. Returns undefined on invalid input. */
export function dateToAgeSeconds(dateStr: string | null | undefined): number | undefined {
	if (!dateStr) return undefined;
	try {
		const date = new Date(dateStr);
		if (Number.isNaN(date.getTime())) return undefined;
		return Math.floor((Date.now() - date.getTime()) / 1000);
	} catch {
		return undefined;
	}
}

/** Clamp a result count to [1, maxVal], returning defaultVal when value is absent or NaN. */
export function clampNumResults(value: number | undefined, defaultVal: number, maxVal: number): number {
	if (!value || Number.isNaN(value)) return defaultVal;
	return Math.min(maxVal, Math.max(1, value));
}

const RECENCY_DAYS: Record<"day" | "week" | "month" | "year", number> = {
	day: 1,
	week: 7,
	month: 30,
	year: 365,
};

/**
 * `YYYY-MM-DD` lower bound for a relative recency window, for engines that only accept absolute `after` dates.
 * `now` is the engine's clock in ms (UTC by default); pass a shifted clock for engines on a local calendar.
 */
export function recencyAfterDate(recency: "day" | "week" | "month" | "year", now = Date.now()): string {
	return new Date(now - RECENCY_DAYS[recency] * 86_400_000).toISOString().slice(0, 10);
}

/** Hard timeout when omp names none. */
const DEFAULT_TIMEOUT_MS = 60_000;

/** The caller's signal combined with a hard timeout, so a stalled connection always settles. */
export function withHardTimeout(signal: AbortSignal | undefined, ms: number = DEFAULT_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Deadlines for {@link fanOutWithDeadlines}. */
export interface FanOutDeadlines {
	/** Past this point the fan-out returns as soon as one task has succeeded. */
	softMs: number;
	/** Past this point the fan-out returns whatever it has, even nothing. */
	hardMs: number;
}

/** What a deadline-bounded fan-out collected when it resolved. */
interface FanOutOutcome<T> {
	/** Result per task index; `undefined` for a task that failed or was still running. */
	results: (T | undefined)[];
	/** Failed tasks in settlement order. A task in neither list was still running when the race resolved. */
	failures: { index: number; error: unknown }[];
}

/**
 * Run `tasks` in parallel and return at the earliest of three exits: every
 * task settled; the soft deadline elapsed with at least one success in hand;
 * the hard deadline elapsed regardless. If the soft deadline fires before any
 * task has succeeded, the fan-out keeps waiting (up to the hard cap) for the
 * first success, so a slow field degrades to fewer answers rather than none.
 * Each task gets `signal` composed with a straggler signal that aborts once
 * the race resolves; failures are collected, never thrown.
 */
export async function fanOutWithDeadlines<T>(
	tasks: readonly ((signal: AbortSignal) => Promise<T>)[],
	signal: AbortSignal,
	deadlines: FanOutDeadlines,
): Promise<FanOutOutcome<T>> {
	const straggler = new AbortController();
	const taskSignal = AbortSignal.any([signal, straggler.signal]);
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const results: (T | undefined)[] = new Array(tasks.length);
	const failures: FanOutOutcome<T>["failures"] = [];
	const firstSuccess = Promise.withResolvers<void>();
	const all = Promise.all(
		tasks.map(async (task, index) => {
			try {
				results[index] = await task(taskSignal);
				firstSuccess.resolve();
			} catch (error) {
				failures.push({ index, error });
			}
		}),
	);

	await Promise.race([all, Bun.sleep(deadlines.softMs)]);
	if (!results.some(result => result !== undefined) && failures.length < tasks.length) {
		await Promise.race([all, firstSuccess.promise, Bun.sleep(Math.max(0, deadlines.hardMs - deadlines.softMs))]);
	}
	straggler.abort();
	// Snapshot: stragglers settling after the abort must not change what the caller sees.
	return { results: [...results], failures: [...failures] };
}

/**
 * Maps quota and auth responses (credit exhaustion, 401/402/403) to short,
 * provider-tagged messages.
 *
 * Returns `null` when the response does not match a known quota/auth signal,
 * leaving the caller to throw its provider-specific fallback error.
 */
const CREDIT_BODY_PATTERN = /credits?\s*(?:exhausted|exceeded)|quota|insufficient/i;

export function classifyProviderHttpError(provider: string, status: number, body: string): SearchProviderError | null {
	if (CREDIT_BODY_PATTERN.test(body)) {
		return new SearchProviderError(provider, `${provider}: credits exhausted`, status);
	}
	if (status === 402) {
		return new SearchProviderError(provider, `${provider}: 402 credits exhausted`, status);
	}
	if (status === 401) {
		return new SearchProviderError(provider, `${provider}: 401 unauthorized`, status);
	}
	if (status === 403) {
		return new SearchProviderError(provider, `${provider}: 403 forbidden`, status);
	}
	return null;
}

/**
 * Collapse runs of whitespace in a loosely-typed provider field, returning
 * `undefined` for missing/non-string/blank values. Shared so tab/newline
 * folding cannot drift between providers.
 */
export function normalizeSearchText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(/\s+/g, " ").trim();
	return text.length > 0 ? text : undefined;
}

/**
 * Bare, deduplicated hosts from `site:` values (`github.com/anthropics` → `github.com`)
 * for provider domain filters; path parts are enforced by the central lenient post-filter.
 */
export function siteHosts(sites: readonly string[]): string[] {
	const hosts = new Set<string>();
	for (const site of sites) {
		const host = site.split("/", 1)[0];
		if (host) hosts.add(host);
	}
	return [...hosts];
}

/**
 * Query text for search APIs that take only plain terms in `syntax`. A query without
 * directives passes through verbatim; otherwise its terms are rendered, and a
 * directives-only query falls back to its constraint values (site hosts, `intitle:`
 * words, …) as keywords, never the operators themselves.
 *
 * @throws {SearchProviderError} 400 when nothing searchable remains (a date-only query).
 */
export function keywordQuery(provider: string, parsed: StructuredQuery, syntax: QuerySyntax): string {
	const query = parsed.hasDirectives ? formatQuery({ ...parsed, raw: "" }, syntax) : parsed.raw.trim();
	if (query) return query;
	throw new SearchProviderError(
		provider,
		`${SEARCH_LABELS[provider]} needs search terms; date-only queries are not supported`,
		400,
	);
}

/**
 * Read a provider response body up to a byte cap, truncating or throwing when
 * the limit is exceeded. Shared so streaming-cap fixes land in one place.
 */
export async function readLimitedText(
	response: Response,
	provider: string,
	maxBytes: number,
	truncate = false,
): Promise<string> {
	const body = await readBoundedBody(response, maxBytes);
	if (!body) return "";
	if (body.truncated && !truncate) {
		throw new SearchProviderError(provider, `${SEARCH_LABELS[provider]} API response exceeded 2 MiB`, 500);
	}
	return decodeBody(body.bytes, response.headers.get("content-type") ?? "");
}

/**
 * Parse a provider-supplied result URL, keeping only absolute http(s) URLs.
 * Returns the normalized string, or `undefined` for anything else.
 */
export function normalizeHttpUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Decode a response body honoring the declared charset (Content-Type header,
 * then, for HTML or untyped bodies, a cheap <meta charset> sniff), falling
 * back to UTF-8.
 */
function decodeBody(bytes: Uint8Array, contentTypeHeader: string): string {
	let label = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentTypeHeader)?.[1];
	// A JSON or text payload may quote a `<meta charset>` tag as data; only an
	// HTML document's own markup declares its encoding that way.
	if (!label && (contentTypeHeader.trim() === "" || /html/i.test(contentTypeHeader))) {
		// All charsets we can decode are ASCII-compatible in the prefix, so a
		// latin1 view of the first 2KB is enough to find a <meta charset>.
		label = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(
			new TextDecoder("latin1").decode(bytes.subarray(0, 2048)),
		)?.[1];
	}
	if (label && !/^utf-?8$/i.test(label)) {
		try {
			// Bun.Encoding's union is narrower than the runtime, which accepts
			// WHATWG labels (shift_jis, euc-kr, gbk, big5, …); unknowns throw here.
			return new TextDecoder(label as Bun.Encoding).decode(bytes);
		} catch {
			// Unknown/unsupported label — fall back to UTF-8.
		}
	}
	// TextDecoder drops a leading BOM, which JSON.parse would otherwise reject.
	return new TextDecoder().decode(bytes);
}
