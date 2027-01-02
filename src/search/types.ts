import type { StructuredQuery } from "./query";

export type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Labels of every provider this extension adds, by the id used in configs. */
export const SEARCH_LABELS: Readonly<Record<string, string>> = {
	sec: "SEC EDGAR",
	gdelt: "GDELT",
	papers: "Academic Papers",
	context7: "Context7",
	serpapi: "SerpApi",
	"serpapi-scholar": "Google Scholar (SerpApi)",
	"serpapi-news": "Google News (SerpApi)",
	"serpapi-patents": "Google Patents (SerpApi)",
	"serpapi-forums": "Google Forums (SerpApi)",
	"serpapi-transcript": "YouTube Transcript (SerpApi)",
	combined: "Combined Search",
	treg: "Treg Web",
	"treg-news": "Treg News",
	"treg-publications": "Treg Publications",
	"treg-google": "Google (Treg)",
	"treg-google-news": "Google News (Treg)",
	"treg-scholar": "Google Scholar (Treg)",
	"treg-patents": "Google Patents (Treg)",
	"treg-bing": "Bing (Treg)",
	"treg-yahoo": "Yahoo (Treg)",
	"treg-x": "X (Treg)",
	"treg-reddit": "Reddit (Treg)",
	"treg-linkedin": "LinkedIn (Treg)",
	"treg-bluesky": "Bluesky (Treg)",
	"treg-youtube": "YouTube (Treg)",
	"treg-tiktok": "TikTok (Treg)",
	"treg-hackernews": "Hacker News (Treg)",
	"treg-github": "GitHub (Treg)",
	"firecrawl-dev": "Firecrawl Developer Index",
	mistral: "Mistral",
	groq: "Groq",
	moonshot: "Moonshot",
	minimax: "MiniMax",
	venice: "Venice",
	qianfan: "Qianfan",
};

/** What a search takes from omp's request. */
export interface SearchParams {
	query: string;
	/** `query` with its `site:`, `after:`, quoted phrases and similar directives split out. */
	parsedQuery?: StructuredQuery;
	recency?: "day" | "week" | "month" | "year";
	limit?: number;
	numSearchResults?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

export interface SearchSource {
	title: string;
	url: string;
	snippet?: string;
	publishedDate?: string;
	ageSeconds?: number;
	author?: string;
}

export interface SearchCitation {
	url: string;
	title: string;
	citedText?: string;
}

export interface SearchUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	searchRequests?: number;
}

export interface SearchResponse {
	provider: string;
	answer?: string;
	sources: SearchSource[];
	citations?: SearchCitation[];
	searchQueries?: string[];
	relatedQuestions?: string[];
	usage?: SearchUsage;
	model?: string;
	requestId?: string;
	authMode?: string;
}

/** A failed search; omp reads `status` (401/403 key problem, 429 rate limit, 204 no results). */
export class SearchProviderError extends Error {
	constructor(
		readonly provider: string,
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "SearchProviderError";
	}
}
