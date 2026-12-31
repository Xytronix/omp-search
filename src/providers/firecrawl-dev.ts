/**
 * Firecrawl's Developer Index: GitHub issues, merged pull requests, READMEs and
 * curated documentation. Works without a key; a Firecrawl key raises the rate limit.
 */
import { formatQuery, parseSearchQuery } from "../search/query";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import { clampNumResults, classifyProviderHttpError, withHardTimeout } from "../search/utils";

/** Hosted only: a self-hosted Firecrawl does not serve this index, so `FIRECRAWL_BASE_URL` never redirects it. */
const DEVELOPER_URL = "https://api.firecrawl.dev/v2/search/developer";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;
const DEVELOPER_PASSAGES = 2;
const DEVELOPER_SNIPPET_CHARS = 2_000;

/** The Developer Index takes a natural-language question; operators would be matched literally. */
const DEVELOPER_QUERY_SYNTAX = { phrases: true } as const;

interface FirecrawlDeveloperResult {
	url?: string | null;
	title?: string | null;
	passages?: Array<{ text?: string | null }> | null;
}

/** `owner/repo` slugs named by `site:github.com/<owner>/<repo>` directives. */
function githubRepos(sites: readonly string[]): string[] {
	const repos = new Set<string>();
	for (const site of sites) {
		const [host, owner, repo] = site.split("/");
		if ((host === "github.com" || host === "www.github.com") && owner && repo) repos.add(`${owner}/${repo}`);
	}
	return [...repos];
}

interface FirecrawlDeveloperResponse {
	success?: boolean;
	error?: string | null;
	results?: unknown;
}

async function callFirecrawlDeveloper(
	apiKey: string | undefined,
	query: URLSearchParams,
	params: SearchParams,
): Promise<FirecrawlDeveloperResponse> {
	const response = await (params.fetch ?? fetch)(`${DEVELOPER_URL}?${query}`, {
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});
	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("firecrawl-dev", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"firecrawl-dev",
			`Firecrawl Developer Index error (${response.status}): ${errorText}`,
			response.status,
		);
	}
	const data = (await response.json()) as FirecrawlDeveloperResponse;
	if (data.success === false) {
		throw new SearchProviderError("firecrawl-dev", data.error?.trim() || "Firecrawl Developer Index request failed");
	}
	return data;
}

/**
 * Search Firecrawl's Developer Index (`GET /v2/search/developer`): ranked
 * GitHub issues, merged pull requests, READMEs and curated documentation with
 * their matched passages in Markdown. `site:github.com/<owner>/<repo>` scopes the repository half.
 */
export async function searchFirecrawlDeveloper(params: SearchParams, apiKey?: string): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const query = new URLSearchParams({
		query: parsed.hasDirectives ? formatQuery(parsed, DEVELOPER_QUERY_SYNTAX) : params.query,
		k: String(numResults),
		passages: String(DEVELOPER_PASSAGES),
	});
	const repos = githubRepos(parsed.sites);
	if (repos.length > 0) {
		// `repos` scopes the repository half only; the doc half is dropped so the scope holds.
		query.set("repos", repos.join(","));
		query.set("types", "issue,pull_request,readme");
	}
	const data = await callFirecrawlDeveloper(apiKey, query, params);
	const sources: SearchSource[] = [];
	for (const result of (Array.isArray(data.results) ? data.results : []) as FirecrawlDeveloperResult[]) {
		if (!result?.url) continue;
		const passages = (result.passages ?? [])
			.map(passage => passage?.text?.trim())
			.filter(Boolean)
			.join("\n\n");
		sources.push({
			title: result.title?.trim() || result.url,
			url: result.url,
			snippet: passages.slice(0, DEVELOPER_SNIPPET_CHARS) || undefined,
		});
	}
	return {
		provider: "firecrawl-dev",
		sources: sources.slice(0, numResults),
		authMode: apiKey ? "api_key" : "keyless",
	};
}

/**
 * Whether a configured Firecrawl key belongs to the user's own Firecrawl server
 * (`FIRECRAWL_BASE_URL`, or its alias `FIRECRAWL_API_URL`), and so must not be
 * sent to the hosted index.
 */
export function firecrawlKeyIsSelfHosted(): boolean {
	return Boolean((process.env.FIRECRAWL_BASE_URL ?? process.env.FIRECRAWL_API_URL)?.trim());
}
