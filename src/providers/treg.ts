/**
 * Searches of the Treg tool catalog (https://treg.to/llms.txt) on its daily
 * free calls, never on a paid one.
 *
 * Every request names an exact catalog id with the `:free` variant, which Treg
 * refuses instead of charging. On top of that, the public catalog must list the
 * id as free before the query is sent, and a reply that reports a charge turns
 * these searches off. Treg's refusals suggest the paid call, so their text is
 * not passed on.
 *
 * Treg returns each upstream's own rows, so a row is read by the field names
 * those upstreams use.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { tryParseJson } from "@oh-my-pi/pi-utils";
import { plainText } from "../mcp/results";
import { GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax, sourceTime, type StructuredQuery } from "../search/query";
import {
	type FetchImpl,
	SEARCH_LABELS,
	type SearchParams,
	SearchProviderError,
	type SearchResponse,
	type SearchSource,
} from "../search/types";
import { clampNumResults, dateToAgeSeconds, keywordQuery, readLimitedText, withHardTimeout } from "../search/utils";
import { asRecord, httpUrl, pushUnique } from "../search/values";
import { startDate } from "./serpapi-direct";

export const TREG_URL = "https://treg.to";
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_RESULTS = 10;
/** A larger page can cost more than a free call covers. */
const MAX_RESULTS = 20;
/** How long the catalog's word that a search is free is relied on. */
const FREE_CHECK_MS = 10 * 60_000;
/** Longest pause Treg may ask for before the one retry of a call that met its concurrency limit. */
const MAX_RETRY_SECONDS = 5;

type Row = Record<string, unknown>;

interface TregSearch {
	/** Catalog id, without `:free`. */
	endpoint: string;
	description: string;
	/** Where the reply holds its rows. */
	rows: readonly string[];
	/** Body field of the search text; default `q`. */
	queryField?: "query";
	syntax: QuerySyntax;
	/** Text added to the query, for engines with operators of their own. */
	operators?(parsed: StructuredQuery): (string | undefined)[];
	/** Further declared body fields. Treg refuses undeclared ones. */
	fields?(parsed: StructuredQuery): Row;
	/** Whether the endpoint takes `limit`. */
	limit?: true;
	/** Rows are posts: untitled, and told apart by their author. */
	posts?: true;
	/** Address of a row, when it is not simply the row's link. */
	link?(row: Row): unknown;
}

const PLAIN: QuerySyntax = { phrases: true, negation: true };
const SITES: QuerySyntax = { ...PLAIN, site: true };
const BOOLEAN: QuerySyntax = { ...PLAIN, or: true };
const RESULTS = ["output", "results"];
const POSTS = ["output", "posts"];
const VIDEOS = ["output", "videos"];

const language = ({ lang }: StructuredQuery): Row => (lang ? { language: lang.split("-")[0] } : {});

/** Ids must be strings: as JSON numbers they have already lost digits. */
function postId(...values: unknown[]): string | undefined {
	return values.find((value): value is string => typeof value === "string" && /^\d{5,25}$/.test(value));
}

export const TREG_SEARCHES = {
	treg: {
		endpoint: "treg.web.search",
		description: "Open web search through Treg's daily free calls",
		rows: RESULTS,
		syntax: SITES,
		limit: true,
	},
	"treg-news": {
		endpoint: "treg.web.search.news",
		description: "Recent news through Treg's daily free calls",
		rows: RESULTS,
		syntax: PLAIN,
		limit: true,
	},
	"treg-publications": {
		endpoint: "treg.web.search.publications",
		description: "Research publications through Treg's daily free calls",
		rows: RESULTS,
		syntax: PLAIN,
		limit: true,
	},
	"treg-google": {
		endpoint: "treg.google.serp.organic",
		description: "Google web results through Treg's daily free calls",
		rows: RESULTS,
		syntax: GOOGLE_QUERY_SYNTAX,
		fields: language,
		limit: true,
	},
	"treg-google-news": {
		endpoint: "treg.google.serp.news",
		description: "Google News through Treg's daily free calls",
		rows: RESULTS,
		syntax: GOOGLE_QUERY_SYNTAX,
		fields: language,
		limit: true,
	},
	"treg-scholar": {
		endpoint: "treg.google.serp.scholar",
		description: "Google Scholar through Treg's daily free calls",
		rows: RESULTS,
		syntax: { ...GOOGLE_QUERY_SYNTAX, dateRange: false },
		limit: true,
	},
	"treg-patents": {
		endpoint: "serper.google.serp.patents",
		description: "Google Patents through Treg's daily free calls",
		rows: ["organic"],
		syntax: BOOLEAN,
	},
	"treg-bing": {
		endpoint: "treg.bing.serp.organic",
		description: "Bing web results through Treg's daily free calls",
		rows: RESULTS,
		syntax: { ...BOOLEAN, site: true, filetype: true },
		fields: language,
	},
	"treg-yahoo": {
		endpoint: "treg.yahoo.serp.organic",
		description: "Yahoo web results through Treg's daily free calls",
		rows: RESULTS,
		syntax: { ...BOOLEAN, site: true },
		fields: language,
	},
	"treg-x": {
		endpoint: "treg.x.search.posts",
		description: "Posts on X (Twitter) through Treg's daily free calls; takes X operators such as from:user",
		rows: POSTS,
		syntax: BOOLEAN,
		operators: ({ after, before, lang }) => [
			after && `since:${after}`,
			before && `until:${before}`,
			lang && `lang:${lang.split("-")[0]}`,
		],
		posts: true,
		link: row => {
			const id = postId(row.tweet_id, row.id);
			const user = [row.screen_name, row.authorUsername, row.author].find(
				name => typeof name === "string" && /^\w{1,20}$/.test(name),
			);
			return id && `https://x.com/${user ?? "i/web"}/status/${id}`;
		},
	},
	"treg-reddit": {
		endpoint: "treg.reddit.search.posts",
		description: "Reddit posts through Treg's daily free calls",
		rows: POSTS,
		syntax: BOOLEAN,
		// `url` of a link post is the page it links to.
		link: ({ permalink }) =>
			typeof permalink === "string" && permalink.startsWith("/r/") ? `https://www.reddit.com${permalink}` : undefined,
	},
	"treg-linkedin": {
		endpoint: "treg.linkedin.search.posts",
		description: "Public LinkedIn posts through Treg's daily free calls",
		rows: POSTS,
		syntax: PLAIN,
		posts: true,
	},
	"treg-bluesky": {
		endpoint: "crawl4ai.bluesky.search.posts",
		description: "Bluesky posts through Treg's daily free calls; takes from:handle and #tag",
		rows: ["rows"],
		queryField: "query",
		syntax: PLAIN,
		fields: ({ after, before }) => ({ ...(after && { since: after }), ...(before && { until: before }) }),
		limit: true,
		posts: true,
	},
	"treg-youtube": {
		endpoint: "treg.youtube.search.videos",
		description: "YouTube videos through Treg's daily free calls",
		rows: VIDEOS,
		syntax: PLAIN,
	},
	"treg-tiktok": {
		endpoint: "treg.tiktok.search.videos",
		description: "TikTok videos through Treg's daily free calls",
		rows: VIDEOS,
		syntax: {},
		limit: true,
		posts: true,
		link: row => {
			const id = postId(row.aweme_id, row.post_id, row.id);
			const author = asRecord(row.author);
			const user = [author?.unique_id, author?.username, row.author].find(
				name => typeof name === "string" && /^[\w.]{1,40}$/.test(name),
			);
			return id && user && `https://www.tiktok.com/@${user}/video/${id}`;
		},
	},
	"treg-hackernews": {
		endpoint: "crawl4ai.hackernews.search.stories",
		description: "Hacker News stories through Treg's daily free calls",
		rows: ["rows"],
		queryField: "query",
		syntax: PLAIN,
		limit: true,
		// The discussion is what was searched; the page it is about may be missing.
		link: ({ hn_url }) => hn_url,
	},
	"treg-github": {
		endpoint: "crawl4ai.github.search.general",
		description: "GitHub repositories through Treg's daily free calls; takes qualifiers such as stars:>100",
		rows: ["rows"],
		queryField: "query",
		syntax: PLAIN,
		// The shared parser reads GitHub's own `language:` as a result language.
		operators: ({ lang }) => [lang && `language:${lang}`],
		limit: true,
	},
} as const satisfies Readonly<Record<string, TregSearch>>;

export type TregSearchId = keyof typeof TREG_SEARCHES;
export const TREG_SEARCH_IDS = Object.keys(TREG_SEARCHES) as TregSearchId[];

// --------------------------------------------------------------------------
// Rows
// --------------------------------------------------------------------------

const LINKS = ["url", "link", "pageUrl", "linkedinUrl", "share_url"];
const TITLES = ["title", "name"];
const TEXTS = [
	"snippet", "description", "content", "highlight", "text", "selftext", "description_snippet",
	"summary", "caption", "desc", "excerpts", "snippets", "highlights",
];
const DATES = [
	"publishedDate", "published_date", "published_at", "datePublished", "iso_date", "created_at_iso", "date",
	"createdUtc", "created_at", "created", "posted", "postedAt", "publish_date", "published", "published_time",
	"create_time", "publicationDate", "year",
];
const AUTHORS = ["authorUsername", "screen_name", "author", "authors", "authorName", "channel", "publisher"];

function first<T>(row: Row, fields: readonly string[], read: (value: unknown) => T | undefined): T | undefined {
	for (const field of fields) {
		const value = read(row[field]);
		if (value !== undefined) return value;
	}
	return undefined;
}

function textOf(value: unknown): string | undefined {
	const text = Array.isArray(value) ? value.filter(part => typeof part === "string").join(" … ") : value;
	return plainText(text, 1_000);
}

function nameOf(value: unknown): string | undefined {
	if (Array.isArray(value)) return value.map(nameOf).filter(Boolean).join(", ") || undefined;
	const person = asRecord(value);
	return person ? first(person, ["unique_id", "username", "name", "nickname"], nameOf) : plainText(value, 200);
}

function dateOf(value: unknown): string | undefined {
	const record = asRecord(value);
	if (record) return dateOf(record.date);
	const text = typeof value === "number" ? String(value) : plainText(value, 100);
	// Unix time, in seconds or milliseconds.
	if (text && /^\d{10}(?:\d{3})?$/.test(text)) return new Date(Number(text.padEnd(13, "0"))).toISOString();
	return text;
}

function toSource(search: TregSearch, entry: unknown): SearchSource | undefined {
	const outer = asRecord(entry);
	const row = asRecord(outer?.aweme_info) ?? outer;
	if (!row) return undefined;
	const url = httpUrl(search.link?.(row)) ?? first(row, LINKS, httpUrl);
	if (!url) return undefined;
	const snippet = first(row, TEXTS, textOf);
	const author = first(row, AUTHORS, nameOf);
	const publishedDate = first(row, DATES, dateOf);
	const title = first(row, TITLES, value => plainText(value, 300));
	const post = search.posts && snippet && plainText(author ? `${author}: ${snippet}` : snippet, 120);
	return {
		title: post || title || snippet?.slice(0, 120) || new URL(url).hostname,
		url,
		snippet,
		author,
		publishedDate,
		// A relative date ("3 weeks ago") is read from `publishedDate`; a lenient parser would misread it.
		ageSeconds: publishedDate && !/ago$/i.test(publishedDate) ? dateToAgeSeconds(publishedDate) : undefined,
	};
}

/** Latest moment a source can be from: a bare year counts to its end. */
function latestTime(source: SearchSource): number | undefined {
	const { publishedDate } = source;
	return publishedDate && /^\d{4}$/.test(publishedDate) ? Date.parse(`${publishedDate}-12-31`) : sourceTime(source);
}

// --------------------------------------------------------------------------
// Calls
// --------------------------------------------------------------------------

/** When the catalog last listed an endpoint as free. */
const freeSince = new Map<string, number>();
/** Set once Treg reports a charge for a free call; no search is sent after that. */
let charged = false;

export function resetTregForTests(): void {
	freeSince.clear();
	charged = false;
}

interface Client {
	id: TregSearchId;
	label: string;
	fetch: FetchImpl;
	signal: AbortSignal;
}

function get(value: unknown, path: readonly string[]): unknown {
	return path.reduce<unknown>((at, key) => asRecord(at)?.[key], value);
}

/** Asks the public catalog, without token or query, whether `endpoint` has free calls. */
async function confirmFree({ id, label, fetch, signal }: Client, endpoint: string): Promise<void> {
	const since = freeSince.get(endpoint);
	if (since !== undefined && Date.now() - since < FREE_CHECK_MS) return;
	const response = await fetch(`${TREG_URL}/catalog/endpoints/${endpoint}`, {
		headers: { Accept: "application/json" },
		redirect: "manual",
		signal,
	});
	const body = await readLimitedText(response, id, MAX_BODY_BYTES);
	if (response.status !== 200) {
		throw new SearchProviderError(
			id,
			`${label}: could not confirm that the search is free (HTTP ${response.status}); nothing was sent`,
			503,
		);
	}
	const entry = asRecord(asRecord(tryParseJson(body))?.endpoint);
	if (entry?.id !== endpoint || entry.method !== "POST" || !asRecord(entry.daily_free)) {
		throw new SearchProviderError(id, `${label}: Treg does not list this search as free now; nothing was sent`, 503);
	}
	freeSince.set(endpoint, Date.now());
}

function quotaError(id: string, label: string, scope: unknown, retryAfter: string | null): SearchProviderError {
	const seconds = /^\d{1,6}$/.exec(retryAfter ?? "")?.[0];
	const what = scope === "concurrency" ? "too many free Treg calls at once" : "Treg's free calls are used up or limited";
	return new SearchProviderError(
		id,
		`${label}: ${what}${seconds ? `; retry after ${seconds}s` : ""}. Paid calls are never made`,
		429,
	);
}

/** The error code of a refusal, when it is one that can be shown. */
export function tregErrorCode(detail: Row | null): string | undefined {
	return typeof detail?.error === "string" && /^[a-z_]{1,60}$/.test(detail.error) ? detail.error : undefined;
}

function callError({ id, label }: Client, response: Response, detail: Row | null): SearchProviderError {
	const { status } = response;
	const fail = (message: string, as = status) => new SearchProviderError(id, `${label}: ${message}`, as);
	const code = tregErrorCode(detail);
	switch (code) {
		case "sponsored_not_offered":
		case "sponsored_unsupported":
			freeSince.clear();
			return fail("Treg has no free calls of this search for your account. Paid calls are never made", 503);
		case "sponsored_over_cap":
			return fail("this search costs more than a free Treg call covers; ask for fewer results");
	}
	if (status === 401) return fail("Treg refused the token");
	if (status === 402) return fail("Treg asked for payment, which is never made");
	if (status === 429) return quotaError(id, label, detail?.limit_scope, response.headers.get("retry-after"));
	return fail(`Treg error (${status})${code ? `: ${code}` : ""}`, status >= 400 ? status : 502);
}

function refuseCharge({ id, label }: Client, response: Response): void {
	const cost = response.headers.get("x-treg-cost-micro");
	if (cost === null || Number(cost) === 0) return;
	charged = true;
	throw chargeError(id, label);
}

function chargeError(id: string, label: string): SearchProviderError {
	return new SearchProviderError(
		id,
		`${label}: Treg reported a charge for a free call. Treg searches are off until omp restarts; check your Treg balance`,
		402,
	);
}

async function call(client: Client, endpoint: string, body: Row, token: string): Promise<{ data: Row | null; response: Response }> {
	const { id, fetch, signal } = client;
	for (let retried = false; ; retried = true) {
		// Another search may have tripped the stop while we awaited the catalog or a free slot.
		if (charged) throw chargeError(id, client.label);
		const response = await fetch(`${TREG_URL}/call/${endpoint}:free`, {
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json", "X-Treg-Token": token },
			body: JSON.stringify(body),
			// The token goes to this address only.
			redirect: "manual",
			signal,
		});
		refuseCharge(client, response);
		const data = asRecord(tryParseJson(await readLimitedText(response, id, MAX_BODY_BYTES)));
		if (response.status === 200) return { data, response };
		const detail = asRecord(data?.detail) ?? data;
		const wait = Number(response.headers.get("retry-after") ?? Number.NaN);
		if (retried || response.status !== 429 || detail?.limit_scope !== "concurrency" || !(wait <= MAX_RETRY_SECONDS)) {
			throw callError(client, response, detail);
		}
		await sleep(wait * 1_000, undefined, { signal }).catch(() => signal.throwIfAborted());
	}
}

interface TregRequest {
	search: TregSearch;
	parsed: StructuredQuery;
	body: Row;
	limit: number;
	/** Start of the requested period. */
	oldest?: number;
}

/** What to send for a search; `provider` is the name the user searches under. */
export function buildTregRequest(provider: string, id: TregSearchId, params: SearchParams): TregRequest {
	const search: TregSearch = TREG_SEARCHES[id];
	const asked = params.parsedQuery ?? parseSearchQuery(params.query);
	const after = startDate(asked, params);
	const parsed = after === asked.after ? asked : { ...asked, after, hasDirectives: true };
	const limit = Math.floor(clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_RESULTS, MAX_RESULTS));
	const query = [keywordQuery(provider, parsed, search.syntax), ...(search.operators?.(parsed) ?? [])]
		.filter(Boolean)
		.join(" ");
	return {
		search,
		parsed,
		body: { [search.queryField ?? "q"]: query, ...search.fields?.(parsed), ...(search.limit && { limit }) },
		limit,
		oldest: params.recency && after ? Date.parse(after) : undefined,
	};
}

export function tregRows(provider: string, label: string, { search }: TregRequest, data: Row | null): unknown[] {
	const rows = get(data, search.rows);
	if (!Array.isArray(rows)) throw new SearchProviderError(provider, `${label}: Treg returned no result list`, 502);
	return rows;
}

export function tregSources(
	provider: string,
	label: string,
	{ search, limit, oldest }: TregRequest,
	rows: readonly unknown[],
): SearchSource[] {
	const found = rows.flatMap(row => toSource(search, row) ?? []);
	if (rows.length > 0 && found.length === 0) {
		throw new SearchProviderError(provider, `${label}: Treg returned results in an unknown format`, 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const source of found) {
		if (sources.length >= limit) break;
		// Few upstreams take a period, so dated rows outside it are dropped here.
		if (oldest !== undefined && (latestTime(source) ?? oldest) < oldest) continue;
		pushUnique(sources, seen, source);
	}
	return sources;
}

/** Runs one of {@link TREG_SEARCHES} on the token's free calls. */
export async function searchTreg(id: TregSearchId, params: SearchParams, token: string): Promise<SearchResponse> {
	const label = SEARCH_LABELS[id]!;
	if (charged) throw chargeError(id, label);
	const request = buildTregRequest(id, id, params);
	const client: Client = {
		id,
		label,
		fetch: params.fetch ?? fetch,
		signal: withHardTimeout(params.signal, params.timeoutMs),
	};
	await confirmFree(client, request.search.endpoint);
	const { data, response } = await call(client, request.search.endpoint, request.body, token);

	const rows = tregRows(id, label, request, data);
	if (rows.length === 0) {
		// A miss that ended early says nothing about whether there are results.
		const stopped = response.headers.get("x-treg-route-stopped");
		if (stopped === "free_call_limit") {
			throw quotaError(id, label, get(data, ["_treg", "limit_scope"]), response.headers.get("retry-after"));
		}
		if (stopped === "free_call_max") {
			throw new SearchProviderError(id, `${label}: no result from the sources a free Treg call covers`, 204);
		}
	}
	return { provider: id, sources: tregSources(id, label, request, rows) };
}
