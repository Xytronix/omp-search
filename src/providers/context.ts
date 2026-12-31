/**
 * Context.dev web search (`POST /v1/search`, `web` index only). Works without a
 * key for up to 10 results; a key allows up to 100, billed per 10 results.
 * Paid extras (highlights, other indexes, swarms) are never requested.
 * https://docs.context.dev/api-reference/web-scraping/search.md
 */
import { tryParseJson } from "@oh-my-pi/pi-utils";
import { type Guard, guardErrors } from "../guard";
import { parseSearchQuery, type StructuredQuery } from "../search/query";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import {
	clampNumResults,
	classifyProviderHttpError,
	dateToAgeSeconds,
	keywordQuery,
	normalizeSearchText,
	readLimitedText,
	recencyAfterDate,
	siteHosts,
	withHardTimeout,
} from "../search/utils";
import { asRecord, httpUrl, pushUnique } from "../search/values";

const SEARCH_URL = "https://api.context.dev/v1/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_KEYLESS_RESULTS = 10;
const MAX_KEYED_RESULTS = 100;
const MAX_QUERY_CHARS = 500;
/** Most `includeDomains` or `excludeDomains` one request accepts. */
const MAX_DOMAINS = 100;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_ERROR_CHARS = 300;

/** The documented operators; sites, dates and languages have their own fields. */
const QUERY_SYNTAX = { phrases: true, or: true, inUrl: true, inTitle: true } as const;

/** Languages the `web` index filters by; any other code is refused with a 400. */
const LANGUAGES: ReadonlySet<string> = new Set(
	(
		"am ar az be bg bn ca ceb cs cy da de el en es et eu fa fi fr gu ha haw he hi hr hu hy id is it ja ka kk kn ko " +
		"ku ky lo lt lv mk ml mn mr ms ne nl no or pa pl ps pt ro ru sk sl so sq sr sv sw ta te th tl tr uk ur uz vi yo zh"
	).split(" "),
);

interface WebIndex {
	id: "web";
	includeDomains?: string[];
	excludeDomains?: string[];
	languages?: string[];
	date?: { from?: string; to?: string };
}

/** The day before an ISO date: `before:` is exclusive, Context.dev's `date.to` includes the whole day. */
function previousDay(date: string): string {
	const [year, month, day] = date.split("-").map(Number);
	return new Date(Date.UTC(year!, month! - 1, day! - 1)).toISOString().slice(0, 10);
}

function webIndex(parsed: StructuredQuery, recency: SearchParams["recency"]): WebIndex {
	const index: WebIndex = { id: "web" };
	const include = siteHosts(parsed.sites).slice(0, MAX_DOMAINS);
	if (include.length > 0) index.includeDomains = include;
	// Excluding the host of `-site:host/path` would drop pages the query still wants; omp's post-filter handles paths.
	const exclude = siteHosts(parsed.excludedSites.filter(site => !site.includes("/"))).slice(0, MAX_DOMAINS);
	if (exclude.length > 0) index.excludeDomains = exclude;
	const language = parsed.lang?.split("-", 1)[0];
	if (language && LANGUAGES.has(language)) index.languages = [language];
	const from = parsed.after ?? (recency && !parsed.before ? recencyAfterDate(recency) : undefined);
	if (from || parsed.before) {
		index.date = { ...(from ? { from } : {}), ...(parsed.before ? { to: previousDay(parsed.before) } : {}) };
	}
	return index;
}

/**
 * Names a failure by Context.dev's `error_code`, then by status. The shared
 * classifier gets no body: it would read `INSUFFICIENT_PERMISSIONS`, or a rate
 * limit that mentions a quota, as exhausted credits.
 */
function httpError(response: Response, body: string, guard: Guard): SearchProviderError {
	const { status } = response;
	const data = asRecord(tryParseJson<unknown>(body));
	const fail = (message: string) => new SearchProviderError("context", message, status);
	switch (data?.error_code) {
		case "KEYLESS_LIMIT_REACHED":
			return fail("Context.dev daily keyless limit reached; it resets at 00:00 UTC, or add an API key");
		case "KEYLESS_OPTION_REQUIRES_KEY":
		case "KEYLESS_UNAVAILABLE":
			return fail("Context.dev needs an API key for this search");
		case "INSUFFICIENT_PERMISSIONS":
			return fail("Context.dev API key lacks the data:execute permission");
	}
	if (status === 429) {
		const seconds = /^\d+$/.exec(response.headers.get("retry-after") ?? "")?.[0];
		return fail(`Context.dev rate limit reached${seconds ? `; retry after ${seconds}s` : ""}`);
	}
	const classified = classifyProviderHttpError("context", status, "");
	if (classified) return classified;
	// Cut only after the key and addresses are out, so no part of them survives at the cut.
	const detail = guard.clean(normalizeSearchText(data?.message) ?? "").slice(0, MAX_ERROR_CHARS);
	return fail(`Context.dev search error (${status})${detail ? `: ${detail}` : ""}`);
}

function parseResults(results: readonly unknown[], limit: number): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const raw of results) {
		if (sources.length === limit) break;
		const result = asRecord(raw);
		const url = httpUrl(result?.url);
		if (!url) continue;
		const publishedDate = normalizeSearchText(result?.published_at);
		pushUnique(sources, seen, {
			title: normalizeSearchText(result?.title) ?? url,
			url,
			snippet: normalizeSearchText(result?.description),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}
	return sources;
}

/**
 * One Context.dev web search, with `apiKey` when given and keyless otherwise.
 *
 * @throws {SearchProviderError} without the key or any address in its message; 204 when nothing matched.
 * Cancellation and timeouts reject with the signal's own error.
 */
export async function searchContext(params: SearchParams, apiKey?: string): Promise<SearchResponse> {
	return guardErrors("context", "Context.dev", async guard => {
		const key = guard.keep(apiKey?.trim() ?? "");
		const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
		const query = keywordQuery("context", parsed, QUERY_SYNTAX);
		if (query.length > MAX_QUERY_CHARS) {
			throw new SearchProviderError("context", `Context.dev queries are limited to ${MAX_QUERY_CHARS} characters`, 400);
		}
		const limit = Math.floor(
			clampNumResults(
				params.numSearchResults ?? params.limit,
				DEFAULT_NUM_RESULTS,
				key ? MAX_KEYED_RESULTS : MAX_KEYLESS_RESULTS,
			),
		);
		const response = await (params.fetch ?? fetch)(SEARCH_URL, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				...(key ? { Authorization: `Bearer ${key}` } : {}),
			},
			body: JSON.stringify({ query, index: webIndex(parsed, params.recency), limit }),
			// The key goes to this address only.
			redirect: "error",
			signal: withHardTimeout(params.signal, params.timeoutMs),
		});
		if (!response.ok) {
			throw httpError(response, await readLimitedText(response, "context", MAX_ERROR_BYTES, true), guard);
		}
		const data = asRecord(tryParseJson<unknown>(await readLimitedText(response, "context", MAX_RESPONSE_BYTES)));
		if (!Array.isArray(data?.results)) {
			throw new SearchProviderError("context", "Context.dev returned an invalid response", 502);
		}
		const sources = parseResults(data.results, limit);
		if (sources.length === 0) throw new SearchProviderError("context", "Context.dev returned no results", 204);
		return {
			provider: "context",
			sources,
			usage: { searchRequests: 1 },
			requestId: normalizeSearchText(data.request_id),
			authMode: key ? "api_key" : "keyless",
		};
	});
}
