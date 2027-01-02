/**
 * SerpApi's Scholar, News, Patents and Forums engines and its YouTube
 * transcripts, called with the user's own SerpApi key.
 *
 * Each engine answers JSON, restricted to the
 * fields read below, and takes its dates as the engine's own parameters.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../search/query";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import {
	clampNumResults,
	dateToAgeSeconds,
	keywordQuery,
	normalizeHttpUrl,
	normalizeSearchText,
	recencyAfterDate,
	withHardTimeout,
} from "../search/utils";
import { pushUnique } from "../search/values";
import { dayBefore } from "./papers/types";
import { requestSerpApi, type SerpApiQuery, serpApiRecords } from "./serpapi";
import { fetchYouTubeTranscriptDirect, renderYouTubeTranscript, youtubeVideoId } from "./youtube-transcript";

/** SerpApi engines exposed as their own providers. */
export const SERPAPI_VERTICAL_ENGINES = {
	"serpapi-scholar": "google_scholar",
	"serpapi-news": "google_news",
	"serpapi-patents": "google_patents",
	"serpapi-forums": "google_forums",
} as const;

export type SerpApiVerticalId = keyof typeof SERPAPI_VERTICAL_ENGINES;
export const SERPAPI_VERTICAL_IDS = [
	"serpapi-scholar",
	"serpapi-news",
	"serpapi-patents",
	"serpapi-forums",
] as const satisfies readonly SerpApiVerticalId[];

export type SerpApiDirectId = SerpApiVerticalId | "serpapi-transcript";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_TITLE_CHARS = 300;
const MAX_SNIPPET_CHARS = 1_000;
const MAX_ANSWER_CHARS = 300;
const MAX_ANSWERS = 2;

type Entry = Record<string, unknown>;

interface Vertical {
	/** Fields to keep in the reply. */
	restrictor: string;
	/** Results per page, for an engine that needs further requests to reach the limit. */
	pageSize?: number;
	query(parsed: StructuredQuery, params: SearchParams, limit: number): SerpApiQuery;
	/** Result entries of a reply, best first. */
	entries(data: Entry): Entry[];
	source(entry: Entry): SearchSource | undefined;
}

// --------------------------------------------------------------------------
// Queries
// --------------------------------------------------------------------------

/** Google's operators without `after:`/`before:`, for engines that take dates as parameters. */
const UNDATED_SYNTAX: QuerySyntax = { ...GOOGLE_QUERY_SYNTAX, dateRange: false };
/** SerpApi's smallest `num` for Google Patents. */
const PATENT_MIN_NUM = 10;

/** The query's inclusive lower date bound: the later of `after:` and the recency window. */
export function startDate(parsed: StructuredQuery, params: SearchParams): string | undefined {
	const window = params.recency && recencyAfterDate(params.recency);
	if (!window || !parsed.after) return window || parsed.after;
	return parsed.after > window ? parsed.after : window;
}

/** The query's inclusive upper date bound; `before:` itself is exclusive. */
function endDate(parsed: StructuredQuery): string | undefined {
	return parsed.before && dayBefore(parsed.before);
}

const compactDate = (date: string | undefined): string | undefined => date?.replaceAll("-", "");

/** Puts back the quotes the parser takes off engine operators it does not know (`author:"D Knuth"`). */
function requoteOperators(parsed: StructuredQuery): StructuredQuery {
	const terms = parsed.terms.map(term =>
		term.phrase ? term : { ...term, text: term.text.replace(/^([a-z]+):(.*\s.*)$/i, '$1:"$2"') },
	);
	return { ...parsed, terms };
}

function scholarQuery(parsed: StructuredQuery, params: SearchParams, limit: number): SerpApiQuery {
	const [language, region] = parsed.lang?.split("-") ?? [];
	return {
		q: keywordQuery("serpapi-scholar", requoteOperators(parsed), UNDATED_SYNTAX),
		// Google lists Chinese by region only; every other language is a bare code.
		lr: language && `lang_${language === "zh" ? `zh-${region === "tw" ? "TW" : "CN"}` : language}`,
		num: limit,
		// Scholar filters by year only, so the bounds widen to whole years.
		as_ylo: startDate(parsed, params)?.slice(0, 4),
		as_yhi: endDate(parsed)?.slice(0, 4),
	};
}

/** Google News takes recency as a `when:` operator inside the query. */
const NEWS_WHEN: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "1d",
	week: "7d",
	month: "30d",
	year: "1y",
};

function newsQuery(parsed: StructuredQuery, params: SearchParams): SerpApiQuery {
	const q = keywordQuery("serpapi-news", requoteOperators(parsed), GOOGLE_QUERY_SYNTAX);
	return { q: params.recency ? `${q} when:${NEWS_WHEN[params.recency]}` : q, hl: parsed.lang };
}

/** Google Patents' own `language` values by ISO code. */
const PATENT_LANGUAGES: Readonly<Record<string, string>> = {
	en: "ENGLISH",
	de: "GERMAN",
	zh: "CHINESE",
	fr: "FRENCH",
	es: "SPANISH",
	ar: "ARABIC",
	ja: "JAPANESE",
	ko: "KOREAN",
	pt: "PORTUGUESE",
	ru: "RUSSIAN",
	it: "ITALIAN",
	nl: "DUTCH",
	sv: "SWEDISH",
	fi: "FINNISH",
	no: "NORWEGIAN",
	da: "DANISH",
};

/**
 * A `name:value` operator standing on its own. One joined to a neighbour by
 * `OR` stays in the query: as a parameter it would apply to every result.
 */
const PATENT_OPERATOR = /(?<!\S)(?<!\bOR\s+)(-?)([a-z]+):("[^"]*"|[^\s()"]+)(?!\S)(?!\s+OR\b)/gi;

/**
 * Works on the raw query, because the shared parser would flatten Google
 * Patents' boolean syntax (`TI=(safety belt) NEAR/5 (baby OR child)`): only
 * the operators SerpApi takes as parameters, and web operators a patent search
 * has no use for, are taken out.
 */
function patentsQuery(parsed: StructuredQuery, params: SearchParams, limit: number): SerpApiQuery {
	const filters: Record<"inventor" | "assignee" | "country" | "status", string[]> = {
		inventor: [],
		assignee: [],
		country: [],
		status: [],
	};
	// The shared parser also accepts a space before a date.
	const raw = parsed.raw.replace(/\b(after|since|before|until):\s+(?=\d)/gi, "$1:");
	const q = raw.replace(PATENT_OPERATOR, (operator: string, sign: string, name: string, value: string) => {
		const field = name.toLowerCase();
		const text = value.replaceAll('"', "").trim();
		switch (field) {
			case "inventor":
			case "assignee":
				if (sign || !text) return operator;
				// Commas separate names; a quoted name that contains one goes in parentheses.
				filters[field].push(value.startsWith('"') && text.includes(",") ? `(${text})` : text);
				return "";
			case "country":
				if (sign || !/^[a-z]{2}(?:,[a-z]{2})*$/i.test(text)) return operator;
				filters.country.push(text.toUpperCase());
				return "";
			case "status":
				if (sign || !/^(?:grant|application)$/i.test(text)) return operator;
				filters.status.push(text.toUpperCase());
				return "";
			case "after":
			case "since":
				return parsed.after ? "" : operator;
			case "before":
			case "until":
				return parsed.before ? "" : operator;
			case "lang":
			case "language":
			case "site":
			case "inurl":
			case "filetype":
				return "";
			case "intitle":
				return sign ? "" : `TI=(${value})`;
			default:
				return operator;
		}
	});
	const after = compactDate(startDate(parsed, params));
	const before = compactDate(endDate(parsed));
	const query = {
		q: q.replace(/\s+/g, " ").trim(),
		inventor: filters.inventor.join(","),
		assignee: filters.assignee.join(","),
		country: filters.country.join(","),
		// Takes a single value.
		status: filters.status.at(-1),
	};
	// A filter alone is a valid patent search; dates or a language alone are not.
	if (!Object.values(query).some(Boolean)) {
		throw new SearchProviderError(
			"serpapi-patents",
			"Google Patents (SerpApi) needs search terms, an inventor or an assignee",
			400,
		);
	}
	return {
		...query,
		language: parsed.lang && (PATENT_LANGUAGES[parsed.lang.split("-")[0]] ?? parsed.lang.toUpperCase()),
		num: Math.max(PATENT_MIN_NUM, limit),
		after: after && `publication:${after}`,
		before: before && `publication:${before}`,
	};
}

const FORUM_PERIOD: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "d",
	week: "w",
	month: "m",
	year: "y",
};

function forumsQuery(parsed: StructuredQuery, params: SearchParams): SerpApiQuery {
	const query = {
		q: keywordQuery("serpapi-forums", requoteOperators(parsed), UNDATED_SYNTAX),
		hl: parsed.lang,
	};
	// SerpApi refuses a period together with explicit dates.
	if (parsed.after || parsed.before) {
		return {
			...query,
			start_date: compactDate(startDate(parsed, params)),
			end_date: compactDate(endDate(parsed)),
		};
	}
	return { ...query, period_unit: params.recency && FORUM_PERIOD[params.recency] };
}

// --------------------------------------------------------------------------
// Results
// --------------------------------------------------------------------------

/** Whitespace-folded text of a field, cut at `max` characters. */
function clip(value: unknown, max: number): string | undefined {
	const text = normalizeSearchText(value);
	return text && text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A source with `details` on the line above its snippet; `undefined` without a title or web link. */
function toSource(
	entry: Entry,
	link: unknown,
	details: readonly (string | undefined)[],
	rest: Pick<SearchSource, "author" | "publishedDate">,
): SearchSource | undefined {
	const url = normalizeHttpUrl(link);
	const title = clip(entry.title, MAX_TITLE_CHARS);
	if (!url || !title) return undefined;
	const lines = [details.filter(Boolean).join(" · "), clip(entry.snippet, MAX_SNIPPET_CHARS)];
	return {
		title,
		url,
		snippet: lines.filter(Boolean).join("\n") || undefined,
		ageSeconds: dateToAgeSeconds(rest.publishedDate),
		...rest,
	};
}

const labelled = (label: string, value: string | undefined): string | undefined => value && `${label}: ${value}`;

function names(value: unknown): string | undefined {
	return Array.isArray(value) ? clip(value.filter(name => typeof name === "string").join(", "), 200) : undefined;
}

/** Year of a Scholar byline, `Authors - Venue, Year - host`. */
const BYLINE_YEAR = /(?:, | - )((?:1[5-9]|20)\d{2})(?= - |$)/;

function scholarSource(entry: Entry): SearchSource | undefined {
	const publication = asRecord(entry.publication_info);
	const byline = clip(publication?.summary, 300);
	const citations = asRecord(asRecord(entry.inline_links)?.cited_by)?.total;
	const pdf = serpApiRecords(entry.resources).find(resource => resource.file_format === "PDF");
	return toSource(
		entry,
		entry.link,
		[
			byline,
			typeof citations === "number" ? `Cited by ${citations}` : undefined,
			labelled("PDF", normalizeHttpUrl(pdf?.link)),
		],
		{
			author: names(serpApiRecords(publication?.authors).map(author => author.name)),
			publishedDate: byline?.match(BYLINE_YEAR)?.[1],
		},
	);
}

/**
 * Google News groups coverage of one event into an entry that may have no link
 * of its own, only a `highlight` and `stories`. Every group's lead article
 * comes first, so one large group cannot use up the limit.
 */
export function newsEntries(data: Entry): Entry[] {
	const leads: Entry[] = [];
	const others: Entry[] = [];
	for (const entry of serpApiRecords(data.news_results)) {
		const highlight = asRecord(entry.highlight);
		const articles = [entry, ...(highlight ? [highlight] : []), ...serpApiRecords(entry.stories)];
		const [lead, ...rest] = articles.filter(article => normalizeHttpUrl(article.link));
		if (lead) leads.push(lead);
		others.push(...rest);
	}
	return [...leads, ...others];
}

function newsSource(entry: Entry): SearchSource | undefined {
	const source = asRecord(entry.source);
	return toSource(entry, entry.link, [labelled("By", names(source?.authors))], {
		author: clip(source?.name, 200),
		publishedDate: normalizeSearchText(entry.iso_date) ?? normalizeSearchText(entry.date),
	});
}

function patentSource(entry: Entry): SearchSource | undefined {
	const assignee = clip(entry.assignee, 200);
	const inventor = clip(entry.inventor, 200);
	return toSource(
		entry,
		entry.patent_link,
		[
			normalizeSearchText(entry.publication_number),
			labelled("Inventor", inventor),
			labelled("Priority", normalizeSearchText(entry.priority_date)),
			labelled("Filed", normalizeSearchText(entry.filing_date)),
			labelled("Granted", normalizeSearchText(entry.grant_date)),
			labelled("PDF", normalizeHttpUrl(entry.pdf)),
		],
		{ author: assignee ?? inventor, publishedDate: normalizeSearchText(entry.publication_date) },
	);
}

function forumAnswer(answer: Entry): string | undefined {
	const text = clip(answer.answer, MAX_ANSWER_CHARS);
	if (!text) return undefined;
	const votes = typeof answer.votes === "number" ? ` (${answer.votes} votes)` : "";
	const link = normalizeHttpUrl(answer.link);
	return `${answer.top_answer === true ? "Top answer" : "Answer"}${votes}: ${text}${link ? ` ${link}` : ""}`;
}

function forumSource(entry: Entry): SearchSource | undefined {
	const meta = clip(entry.displayed_meta, 200);
	const source = toSource(entry, entry.link, [meta], {
		author: clip(entry.source, 200),
		publishedDate: normalizeSearchText(entry.date) ?? meta?.match(/\d+ [a-z]+ ago/i)?.[0],
	});
	const answers = serpApiRecords(entry.answers).flatMap(answer => forumAnswer(answer) ?? []);
	if (source && answers.length > 0) {
		source.snippet = [source.snippet, ...answers.slice(0, MAX_ANSWERS)].filter(Boolean).join("\n");
	}
	return source;
}

// --------------------------------------------------------------------------
// Searches
// --------------------------------------------------------------------------

const organicEntries = (data: Entry): Entry[] => serpApiRecords(data.organic_results);

export const NEWS_FIELDS = "title,link,snippet,source.{name,authors},iso_date,date";

const VERTICALS: Record<SerpApiVerticalId, Vertical> = {
	"serpapi-scholar": {
		restrictor:
			"organic_results[].{title,link,snippet,publication_info,inline_links.cited_by,resources[].{file_format,link}},error",
		query: scholarQuery,
		entries: organicEntries,
		source: scholarSource,
	},
	"serpapi-news": {
		restrictor: `news_results[].{${NEWS_FIELDS},highlight.{${NEWS_FIELDS}},stories[].{${NEWS_FIELDS}}},error`,
		query: newsQuery,
		entries: newsEntries,
		source: newsSource,
	},
	"serpapi-patents": {
		restrictor:
			"organic_results[].{title,patent_link,snippet,publication_number,assignee,inventor,priority_date,filing_date,grant_date,publication_date,pdf},error",
		query: patentsQuery,
		entries: organicEntries,
		source: patentSource,
	},
	"serpapi-forums": {
		restrictor:
			"organic_results[].{title,link,snippet,source,date,displayed_meta,answers},serpapi_pagination.{next},error",
		pageSize: 10,
		query: forumsQuery,
		entries: organicEntries,
		source: forumSource,
	},
};

async function searchVertical(id: SerpApiVerticalId, params: SearchParams, apiKey: string): Promise<SearchResponse> {
	const { restrictor, pageSize, query, entries, source } = VERTICALS[id];
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const engine = SERPAPI_VERTICAL_ENGINES[id];
	const engineQuery = query(params.parsedQuery ?? parseSearchQuery(params.query), params, limit);
	// One deadline for all pages.
	const signal = withHardTimeout(params.signal, params.timeoutMs);
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	// SerpApi bills every page as a search, so none is requested beyond the limit's own.
	for (let start = 0; start < limit && sources.length < limit; start += pageSize ?? limit) {
		const data = await requestSerpApi(apiKey, {
			engine,
			query: { ...engineQuery, start: start || undefined },
			jsonRestrictor: restrictor,
			provider: id,
			signal,
			timeoutMs: params.timeoutMs,
			fetch: params.fetch,
		});
		for (const entry of entries(data)) {
			if (sources.length >= limit) break;
			const found = source(entry);
			if (found) pushUnique(sources, seen, found);
		}
		if (!asRecord(data.serpapi_pagination)?.next) break;
	}
	if (sources.length === 0) throw new SearchProviderError(id, `SerpApi ${engine} returned no results.`, 204);
	return { provider: id, sources, authMode: "api_key" };
}

const LANGUAGE_DIRECTIVE = /(?:^|\s)lang(?:uage)?:(\S+)/i;

async function searchTranscript(params: SearchParams, apiKey: string): Promise<SearchResponse> {
	// Read from the raw query: the parser lowercases language codes (`zh-Hans`) and takes a leading `-` off a video id.
	const language = LANGUAGE_DIRECTIVE.exec(params.query)?.[1];
	const videoId = youtubeVideoId(params.query.replace(LANGUAGE_DIRECTIVE, ""));
	if (!videoId) {
		throw new SearchProviderError(
			"serpapi-transcript",
			"serpapi-transcript takes a YouTube video URL or 11-character video id as the query, optionally with lang:<code>.",
			400,
		);
	}
	const transcript = await fetchYouTubeTranscriptDirect(videoId, apiKey, {
		language,
		signal: params.signal,
		timeoutMs: params.timeoutMs,
		fetch: params.fetch,
	});
	return {
		provider: "serpapi-transcript",
		answer: renderYouTubeTranscript(transcript),
		sources: [
			{ title: transcript.title ?? `YouTube video ${videoId}`, url: transcript.url, author: transcript.channel },
		],
		authMode: "api_key",
	};
}

/**
 * Search one of SerpApi's engines with the user's key.
 *
 * # Errors
 * {@link SearchProviderError} tagged `id`: 400 for a query the engine cannot
 * take, 204 for no results (404 for a video without a transcript), otherwise
 * as {@link requestSerpApi}. Aborts and timeouts propagate.
 */
export function searchSerpApiDirect(
	id: SerpApiDirectId,
	params: SearchParams,
	apiKey: string,
): Promise<SearchResponse> {
	return id === "serpapi-transcript" ? searchTranscript(params, apiKey) : searchVertical(id, params, apiKey);
}
