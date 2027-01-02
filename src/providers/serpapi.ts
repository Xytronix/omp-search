/**
 * SerpApi search provider.
 *
 * Calls SerpApi's REST endpoint (`https://serpapi.com/search.json`) with the
 * user's `SERPAPI_API_KEY`. Plain queries use the `google_light` engine; a
 * recency filter switches to the full `google` engine, which honors `tbs`.
 * Each request returns one page of at most ten results. Every request sends a
 * `json_restrictor` so SerpApi returns only the fields omp reads.
 */
import { asRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../search/query";
import {
	type FetchImpl,
	type SearchParams,
	SearchProviderError,
	type SearchResponse,
	type SearchSource,
} from "../search/types";
import {
	clampNumResults,
	classifyProviderHttpError,
	dateToAgeSeconds,
	normalizeHttpUrl,
	normalizeSearchText,
	readLimitedText,
	withHardTimeout,
} from "../search/utils";

const SERPAPI_SEARCH_URL = "https://serpapi.com/search.json";
const DEFAULT_NUM_RESULTS = 10;
/** Google returns one page of ten results; SerpApi bills each further page as another search. */
const MAX_NUM_RESULTS = 10;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
/** Longest upstream error text quoted in a message. */
const MAX_ERROR_CHARS = 500;

const RECENCY_TBS: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

/** Fields the web-search normalizer reads from a Google SERP. */
const GOOGLE_JSON_RESTRICTOR = [
	"organic_results[].{title,link,snippet,date}",
	"news_results[].{title,link,snippet,date}",
	"top_stories",
	"answer_box",
	"knowledge_graph.{title,type,description,website}",
	"related_questions[].{question}",
	"error",
].join(",");

/** Query parameters of one SerpApi request; `undefined` values are dropped. */
export type SerpApiQuery = Record<string, string | number | boolean | undefined>;

export interface SerpApiRequest {
	engine:
		| "google"
		| "google_light"
		| "google_scholar"
		| "google_news"
		| "google_patents"
		| "google_forums"
		| "google_maps"
		| "google_maps_reviews"
		| "google_shopping"
		| "google_flights"
		| "google_hotels"
		| "google_images"
		| "google_jobs"
		| "google_events"
		| "google_trends"
		| "amazon"
		| "youtube_video_transcript";
	query: SerpApiQuery;
	/** SerpApi `json_restrictor`: comma-separated fields to keep in the reply. */
	jsonRestrictor?: string;
	/** Id of the provider that errors are tagged with; default `serpapi`. */
	provider?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

/** SerpApi's no-results reply: HTTP 200 with an `error` field, not a failure. */
const NO_RESULTS_PATTERN = /hasn't returned any results|no results found/i;

/** Error text SerpApi puts in a JSON body, else the raw (trimmed) body. */
function errorMessage(body: string): string {
	const parsed = asRecord(tryParseJson(body));
	return normalizeSearchText(parsed?.error) ?? (normalizeSearchText(body) || "empty response");
}

/** The request URL; `api_key` is the only credential SerpApi accepts. */
function buildSerpApiUrl(apiKey: string, request: Pick<SerpApiRequest, "engine" | "query" | "jsonRestrictor">): URL {
	const url = new URL(SERPAPI_SEARCH_URL);
	url.searchParams.set("engine", request.engine);
	for (const [name, value] of Object.entries(request.query)) {
		if (value === undefined || value === "") continue;
		url.searchParams.set(name, String(value));
	}
	if (request.jsonRestrictor) url.searchParams.set("json_restrictor", request.jsonRestrictor);
	url.searchParams.set("api_key", apiKey);
	return url;
}

/**
 * One SerpApi request. Returns the parsed JSON body; a "no results" reply comes
 * back as-is so callers normalize it to an empty list.
 *
 * # Errors
 * {@link SearchProviderError} on a transport failure, a non-2xx status (quota
 * and authorization failures named as such), an error field in a 200 reply, or
 * invalid JSON. Every message has the key removed: the request URL carries it,
 * and upstream or intermediary errors may echo that URL.
 */
export async function requestSerpApi(apiKey: string, request: SerpApiRequest): Promise<Record<string, unknown>> {
	const provider = request.provider ?? "serpapi";
	// Cut only after the key is out, so no part of it survives at the cut.
	const redact = (text: string) =>
		text
			.replaceAll(apiKey, "<redacted>")
			.replace(/api_key=[^&\s"'<>]+/gi, "api_key=<redacted>")
			.slice(0, MAX_ERROR_CHARS);
	let response: Response;
	try {
		response = await (request.fetch ?? fetch)(buildSerpApiUrl(apiKey, request), {
			headers: { Accept: "application/json" },
			signal: withHardTimeout(request.signal, request.timeoutMs),
		});
	} catch (error) {
		if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		throw new SearchProviderError(provider, `SerpApi request failed: ${redact(String(error))}`);
	}
	if (!response.ok) {
		const body = await readLimitedText(response, provider, MAX_ERROR_BYTES, true);
		const message = redact(errorMessage(body));
		if (/run out of searches/i.test(message)) {
			throw new SearchProviderError(
				provider,
				`${provider}: monthly search quota exhausted (${message})`,
				response.status,
			);
		}
		throw (
			classifyProviderHttpError(provider, response.status, body) ??
			new SearchProviderError(provider, `SerpApi error (${response.status}): ${message}`, response.status)
		);
	}
	const data = asRecord(tryParseJson(await readLimitedText(response, provider, MAX_RESPONSE_BYTES)));
	if (!data) throw new SearchProviderError(provider, "SerpApi returned invalid JSON", 502);
	const error = normalizeSearchText(data.error);
	if (error && !NO_RESULTS_PATTERN.test(error)) {
		throw new SearchProviderError(provider, `SerpApi error: ${redact(error)}`, 400);
	}
	return data;
}

/** Records of an array-valued field, skipping non-objects. */
export function serpApiRecords(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return [];
	const records: Record<string, unknown>[] = [];
	for (const entry of value) {
		const record = asRecord(entry);
		if (record) records.push(record);
	}
	return records;
}

/** Maps unified search params onto a SerpApi Google request. */
function buildSerpApiSearchRequest(params: SearchParams): {
	engine: SerpApiRequest["engine"];
	query: SerpApiQuery;
	jsonRestrictor: string;
	numResults: number;
} {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const q = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	if (!params.recency) {
		return { engine: "google_light", query: { q }, jsonRestrictor: GOOGLE_JSON_RESTRICTOR, numResults };
	}
	return {
		engine: "google",
		query: { q, tbs: RECENCY_TBS[params.recency] },
		jsonRestrictor: GOOGLE_JSON_RESTRICTOR,
		numResults,
	};
}

/** Answer-box text across the shapes SerpApi uses (direct answer, calculator, snippet, list). */
function answerBoxText(box: Record<string, unknown> | null): string | undefined {
	if (!box) return undefined;
	const parts = [normalizeSearchText(box.answer), normalizeSearchText(box.result), normalizeSearchText(box.snippet)];
	const list = Array.isArray(box.list) ? box.list.map(normalizeSearchText).filter(Boolean) : [];
	if (list.length > 0) parts.push(list.map(entry => `- ${entry}`).join("\n"));
	const answer = parts.filter(Boolean).join("\n");
	return answer || undefined;
}

/** Normalizes a Google SERP into the unified search response. */
function normalizeSerpApiSearch(data: Record<string, unknown>, numResults: number): SearchResponse {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const entries = [
		...serpApiRecords(data.organic_results),
		...serpApiRecords(data.news_results),
		// The full Google engine groups multi-row Top Stories into an object keyed by section title.
		...(Array.isArray(data.top_stories)
			? serpApiRecords(data.top_stories)
			: Object.values(asRecord(data.top_stories) ?? {}).flatMap(serpApiRecords)),
	];
	for (const entry of entries) {
		if (sources.length >= numResults) break;
		const url = normalizeHttpUrl(entry.link);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const date = typeof entry.date === "string" ? entry.date : undefined;
		sources.push({
			title: normalizeSearchText(entry.title) ?? url,
			url,
			snippet: normalizeSearchText(entry.snippet),
			publishedDate: date,
			ageSeconds: dateToAgeSeconds(date),
		});
	}

	const knowledge = asRecord(data.knowledge_graph);
	const knowledgeText = knowledge
		? [normalizeSearchText(knowledge.title), normalizeSearchText(knowledge.description)].filter(Boolean).join(": ")
		: "";
	const answer = answerBoxText(asRecord(data.answer_box)) ?? (knowledgeText || undefined);
	const relatedQuestions = serpApiRecords(data.related_questions)
		.map(entry => normalizeSearchText(entry.question))
		.filter((question): question is string => question !== undefined);

	return {
		provider: "serpapi",
		answer,
		sources,
		relatedQuestions: relatedQuestions.length > 0 ? relatedQuestions : undefined,
		authMode: "api_key",
	};
}

/** Execute a SerpApi Google search with the user's SerpApi key. */
export async function searchSerpApi(params: SearchParams, apiKey: string): Promise<SearchResponse> {
	const { engine, query, jsonRestrictor, numResults } = buildSerpApiSearchRequest(params);
	const data = await requestSerpApi(apiKey, {
		engine,
		query,
		jsonRestrictor,
		signal: params.signal,
		timeoutMs: params.timeoutMs,
		fetch: params.fetch,
	});
	return normalizeSerpApiSearch(data, numResults);
}
