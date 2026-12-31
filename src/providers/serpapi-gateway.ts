/**
 * SerpApi through the user's Bifrost MCP gateway, for gateways that serve
 * SerpApi's MCP server under the name `SerpAPI`: Google results, the Scholar,
 * News, Patents and Forums engines, and YouTube transcripts.
 *
 * `BIFROST_SERPAPI_ENGINE` overrides the engine of `serpapi`
 * (default: google_light, google with a recency filter).
 */
import { $env } from "@oh-my-pi/pi-utils";
import {
	asArray,
	asRecord,
	gatewayText as text,
	httpUrl,
	nonEmpty as trimmed,
	pushUnique as pushSource,
} from "../gateway/client";
import { asProviderCall, callGatewayTool, type PlannedSearch } from "../gateway/search";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax } from "../search/query";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import { clampNumResults, dateToAgeSeconds } from "../search/utils";
import { fetchYouTubeTranscript, renderYouTubeTranscript, youtubeVideoId } from "./youtube-transcript";

const RECENCY_DAYS: Record<"day" | "week" | "month" | "year", number> = { day: 1, week: 7, month: 31, year: 365 };

/** Light engine: fast and small, but it takes no `tbs`, so it cannot filter by date. */
const SERPAPI_DEFAULT_ENGINE = "google_light";
/** Full engine, used when a recency filter needs `tbs`. */
const SERPAPI_RECENCY_ENGINE = "google";
/**
 * The full `google` engine answers 40 KB and more, past the gateway's 32 KiB
 * `executeToolCode` cap; this projection keeps only the fields the normalizer reads.
 */
const SERPAPI_GOOGLE_JSON_RESTRICTOR =
	"organic_results[].{title,link,snippet,description,date,source},news_results[].{title,link,snippet,description,date,source},answer_box,knowledge_graph.{title,description,website,source},related_questions[].{question},search_metadata.{id},error";
const SERPAPI_DEFAULT_NUM_RESULTS = 10;
const SERPAPI_MAX_NUM_RESULTS = 20;

/** Google parses the full classic operator set inline, `before:`/`after:` included. */
const SERPAPI_QUERY_SYNTAX: QuerySyntax = GOOGLE_QUERY_SYNTAX;

const SERPAPI_RECENCY: Record<"day" | "week" | "month" | "year", string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

function buildSerpApiCall(params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, SERPAPI_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, SERPAPI_DEFAULT_NUM_RESULTS, SERPAPI_MAX_NUM_RESULTS),
	);
	const engine =
		trimmed($env.BIFROST_SERPAPI_ENGINE) ?? (params.recency ? SERPAPI_RECENCY_ENGINE : SERPAPI_DEFAULT_ENGINE);
	return {
		numResults,
		call: {
			server: "SerpAPI",
			tool: "search",
			args: {
				mode: "compact",
				params: {
					q: query,
					engine,
					num: numResults,
					tbs: params.recency ? SERPAPI_RECENCY[params.recency] : undefined,
					json_restrictor: engine === "google" ? SERPAPI_GOOGLE_JSON_RESTRICTOR : undefined,
				},
			},
		},
	};
}

/** Answer-box text, flattened across the shapes SerpApi uses per engine. */
function serpApiAnswer(box: Record<string, unknown> | null): string | undefined {
	if (!box) return undefined;
	const parts = [text(box.answer), text(box.result), text(box.snippet)];
	const list = asArray(box.list ?? box.snippet_highlighted_words)
		.map(entry => text(entry))
		.filter((entry): entry is string => Boolean(entry));
	if (list.length > 0) parts.push(list.map(entry => `- ${entry}`).join("\n"));
	const answer = parts.filter(Boolean).join("\n");
	return answer || undefined;
}

function normalizeSerpApiResponse(value: unknown, numResults: number): SearchResponse {
	const root = asRecord(value);
	if (!root) {
		throw new SearchProviderError("serpapi", "SerpApi returned no structured results.", 204);
	}
	const error = text(root.error);
	if (error && asArray(root.organic_results).length === 0) {
		throw new SearchProviderError("serpapi", `SerpApi error: ${error}`, 502);
	}

	const sources: SearchSource[] = [];
	const seen = new Set<string>();

	const knowledge = asRecord(root.knowledge_graph);
	if (knowledge) {
		const url = httpUrl(asRecord(knowledge.source)?.link) ?? httpUrl(knowledge.website);
		const title = text(knowledge.title, 300);
		if (url && title) {
			pushSource(sources, seen, { title, url, snippet: text(knowledge.description) });
		}
	}

	for (const entry of [...asArray(root.organic_results), ...asArray(root.news_results)]) {
		if (sources.length >= numResults) break;
		const result = asRecord(entry);
		if (!result) continue;
		const url = httpUrl(result.link);
		const title = text(result.title, 300);
		if (!url || !title) continue;
		const date = text(result.date, 100);
		pushSource(sources, seen, {
			title,
			url,
			snippet: text(result.snippet) ?? text(result.description),
			publishedDate: date,
			ageSeconds: dateToAgeSeconds(typeof result.date === "string" ? result.date : undefined),
			author: text(result.source, 200),
		});
	}

	const relatedQuestions = asArray(root.related_questions)
		.map(entry => text(asRecord(entry)?.question, 300))
		.filter((question): question is string => Boolean(question));

	return {
		provider: "serpapi",
		answer: serpApiAnswer(asRecord(root.answer_box)),
		sources,
		relatedQuestions: relatedQuestions.length > 0 ? relatedQuestions : undefined,
		requestId: text(asRecord(root.search_metadata)?.id, 100),
		authMode: "bifrost-gateway",
	};
}

export async function searchSerpApiGateway(params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildSerpApiCall(params);
	return normalizeSerpApiResponse(await callGatewayTool("serpapi", call, params), numResults);
}

// --------------------------------------------------------------------------
// SerpApi verticals — one engine each, answered as Markdown
// --------------------------------------------------------------------------

/**
 * SerpApi engines exposed as their own providers. Their JSON replies run to
 * 40-60 KB, past the gateway's 32 KiB `executeToolCode` cap, so each asks for
 * SerpApi's Markdown rendering (`output: "md"`, 7-20 KB) and reads its result
 * tables.
 */
const SERPAPI_VERTICAL_ENGINES = {
	"serpapi-scholar": "google_scholar",
	"serpapi-news": "google_news",
	"serpapi-patents": "google_patents",
	"serpapi-forums": "google_forums",
} as const;

type SerpApiVerticalId = keyof typeof SERPAPI_VERTICAL_ENGINES;
export const SERPAPI_VERTICAL_IDS = [
	"serpapi-scholar",
	"serpapi-news",
	"serpapi-patents",
	"serpapi-forums",
] as const satisfies readonly SerpApiVerticalId[];

/** Google News takes recency as a `when:` operator inside the query. */
const SERPAPI_NEWS_WHEN: Record<"day" | "week" | "month" | "year", string> = {
	day: "1d",
	week: "7d",
	month: "30d",
	year: "1y",
};

/** Each engine's own date filter, as documented on serpapi.com. */
function serpApiVerticalRecency(
	id: SerpApiVerticalId,
	recency: "day" | "week" | "month" | "year",
): { query?: string; params: Record<string, string | number> } {
	const start = new Date(Date.now() - RECENCY_DAYS[recency] * 86_400_000);
	switch (id) {
		case "serpapi-news":
			return { query: `when:${SERPAPI_NEWS_WHEN[recency]}`, params: {} };
		case "serpapi-scholar":
			return { params: { as_ylo: start.getUTCFullYear() } };
		case "serpapi-patents":
			return { params: { after: `publication:${start.toISOString().slice(0, 10).replaceAll("-", "")}` } };
		case "serpapi-forums":
			return { params: { tbs: SERPAPI_RECENCY[recency] } };
	}
}

function buildSerpApiVerticalCall(id: SerpApiVerticalId, params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const formatted = parsed.hasDirectives ? formatQuery(parsed, SERPAPI_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, SERPAPI_DEFAULT_NUM_RESULTS, SERPAPI_MAX_NUM_RESULTS),
	);
	const recency = params.recency ? serpApiVerticalRecency(id, params.recency) : undefined;
	const query = recency?.query ? `${formatted} ${recency.query}` : formatted;
	return {
		numResults,
		call: {
			server: "SerpAPI",
			tool: "search",
			args: {
				mode: "compact",
				params: {
					q: query,
					engine: SERPAPI_VERTICAL_ENGINES[id],
					output: "md",
					// Scholar takes 1-20 results per page; the other engines page at their own size.
					num: id === "serpapi-scholar" ? numResults : undefined,
					...recency?.params,
				},
			},
		},
	};
}

/** Cells of one Markdown table row; `\|` is a literal pipe inside a cell. */
function tableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split(/(?<!\\)\|/)
		.map(cell => cell.replaceAll("\\|", "|").trim());
}

const MARKDOWN_LINK = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/;

/**
 * Read the result tables (`## … Results` sections) of SerpApi's Markdown
 * rendering. Columns are matched by header name, since each engine lays its
 * table out differently: the title cell carries a Markdown link (patents put
 * a bare URL in `Patent Link` instead).
 */
function normalizeSerpApiMarkdown(provider: SerpApiVerticalId, value: unknown, limit: number): SearchResponse {
	if (typeof value !== "string" || !value.trim()) {
		throw new SearchProviderError(provider, "SerpApi returned no Markdown result.", 204);
	}
	const frontMatter = /^---\n[\s\S]*?\n---\n/.exec(value);
	const body = frontMatter ? value.slice(frontMatter[0].length) : value;
	// SerpApi renders a failed or empty search as an `## Error` section holding its message.
	const upstreamError = /^## Error\n+([^\n]+)/m.exec(body);
	if (upstreamError) {
		throw new SearchProviderError(provider, `SerpApi error: ${upstreamError[1].trim()}`, 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const section of body.split(/^## /m).slice(1)) {
		const [heading = "", ...lines] = section.split("\n");
		if (!/results$/i.test(heading.trim())) continue;
		const rows = lines.filter(line => line.trimStart().startsWith("|"));
		const header = rows[0] ? tableCells(rows[0]).map(cell => cell.toLowerCase()) : [];
		const column = (row: string[], ...names: string[]) => {
			for (const name of names) {
				const index = header.indexOf(name);
				if (index >= 0 && row[index]) return row[index];
			}
			return undefined;
		};
		for (const line of rows.slice(2)) {
			if (sources.length >= limit) break;
			const row = tableCells(line);
			const titleCell = column(row, "title") ?? "";
			const link = MARKDOWN_LINK.exec(titleCell);
			const url = httpUrl(link?.[2]) ?? httpUrl(column(row, "link", "patent link"));
			const title = text(link ? link[1] : titleCell, 300);
			if (!url || !title) continue;
			const date = column(row, "iso date", "publication date", "date");
			pushSource(sources, seen, {
				title,
				url,
				snippet: text(column(row, "snippet")),
				publishedDate: text(date, 100),
				ageSeconds: dateToAgeSeconds(date),
				author: text(column(row, "source name", "source", "assignee", "inventor"), 200),
			});
		}
	}
	if (sources.length === 0) {
		throw new SearchProviderError(
			provider,
			`SerpApi ${SERPAPI_VERTICAL_ENGINES[provider]} returned no results.`,
			204,
		);
	}
	return { provider, sources, authMode: "bifrost-gateway" };
}

export async function searchSerpApiVertical(id: SerpApiVerticalId, params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildSerpApiVerticalCall(id, params);
	return normalizeSerpApiMarkdown(id, await callGatewayTool(id, call, params), numResults);
}

// --------------------------------------------------------------------------
// SerpApi YouTube transcript — the query names a video
// --------------------------------------------------------------------------

export async function searchYouTubeTranscript(params: SearchParams): Promise<SearchResponse> {
	const videoId = youtubeVideoId(params.query);
	if (!videoId) {
		throw new SearchProviderError(
			"serpapi-transcript",
			"serpapi-transcript takes a YouTube video URL or 11-character video id as the query.",
			400,
		);
	}
	const transcript = await asProviderCall("serpapi-transcript", () =>
		fetchYouTubeTranscript(videoId, { signal: params.signal, timeoutMs: params.timeoutMs, fetch: params.fetch }),
	);
	return {
		provider: "serpapi-transcript",
		answer: renderYouTubeTranscript(transcript),
		sources: [
			{ title: transcript.title ?? `YouTube video ${videoId}`, url: transcript.url, author: transcript.channel },
		],
		authMode: "bifrost-gateway",
	};
}
