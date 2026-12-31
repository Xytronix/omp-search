import { asRecord } from "@oh-my-pi/pi-utils";
import { withAuth } from "../host-root";
import type { ModelSearchParams } from "../hook";
import {
	applyQueryConstraints,
	formatQuery,
	GOOGLE_QUERY_SYNTAX,
	parseSearchQuery,
	type StructuredQuery,
} from "../search/query";
import { SearchProviderError, type SearchResponse, type SearchSource, type SearchUsage } from "../search/types";
import {
	clampNumResults,
	classifyProviderHttpError,
	normalizeHttpUrl,
	normalizeSearchText,
	withHardTimeout,
} from "../search/utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
/** `executed_tools` actions that ran a search; `browser.open` and `browser.find` read pages and are not searches. */
const SEARCH_ACTIONS: Record<string, true> = { "browser.search": true, browser_search: true };

/**
 * Groq serves `browser_search` only on its global endpoint; regional and
 * sovereign `*.groq.com` endpoints do not offer the tool. A non-Groq host (a
 * proxy or gateway) is taken to forward to the global endpoint.
 */
function supportsBrowserSearch(baseUrl: string): boolean {
	const host = URL.parse(baseUrl)?.hostname;
	if (!host) return false;
	return host === "api.groq.com" || !(host === "groq.com" || host.endsWith(".groq.com"));
}

/** GPT-OSS takes low, medium and high; anything else maps to the nearest, and no choice to `low`. */
function reasoningEffort(level: string | undefined): "low" | "medium" | "high" {
	if (level === "medium") return "medium";
	return level === "high" || level === "xhigh" || level === "max" ? "high" : "low";
}

/**
 * Groq's server-side `browser_search` tool on the GPT-OSS models
 * (https://console.groq.com/docs/tool-use/built-in-tools/browser-search).
 * Groq runs the search loop itself and returns what it read in
 * `message.executed_tools`.
 */
function buildRequestBody(params: ModelSearchParams, parsed: StructuredQuery): Record<string, unknown> {
	const query = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const body: Record<string, unknown> = {
		model: params.model.requestModelId ?? params.model.id,
		messages: [
			...(params.systemPrompt ? [{ role: "system", content: params.systemPrompt }] : []),
			{ role: "user", content: query },
		],
		tools: [{ type: "browser_search" }],
		tool_choice: "required",
		stream: false,
		// Groq recommends `low` for browser search: higher efforts browse longer for little gain.
		reasoning_effort: reasoningEffort(params.thinkingLevel),
	};
	if (params.maxOutputTokens !== undefined) body.max_completion_tokens = params.maxOutputTokens;
	if (params.temperature !== undefined) body.temperature = params.temperature;
	return body;
}

/** Search hits and opened pages from `executed_tools`, first occurrence of each URL. */
function executedToolSources(executedTools: unknown[]): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const add = (raw: unknown) => {
		const result = asRecord(raw);
		const url = normalizeHttpUrl(result?.url);
		if (!url || seen.has(url)) return;
		seen.add(url);
		const snippet = normalizeSearchText(result?.content);
		sources.push({ title: normalizeSearchText(result?.title) ?? url, url, ...(snippet ? { snippet } : {}) });
	};
	for (const rawTool of executedTools) {
		const tool = asRecord(rawTool);
		const results = asRecord(tool?.search_results)?.results;
		if (Array.isArray(results)) results.forEach(add);
		if (Array.isArray(tool?.browser_results)) tool.browser_results.forEach(add);
	}
	return sources;
}

/**
 * Keep sources until `limit` of them survive `query`'s constraint filter, the
 * same {@link applyQueryConstraints} pass the orchestrator runs (scope held,
 * `intitle:`/`filetype:`/date relaxed only when nothing matches). Sources that
 * fail it on the way stay so the pipeline drops and reports them; capping
 * first would hide a matching hit that Groq already returned.
 */
function capSources(sources: SearchSource[], limit: number, query: StructuredQuery | undefined): SearchSource[] {
	if (!query?.hasConstraints) return sources.slice(0, limit);
	const matching = new Set(applyQueryConstraints(sources, query).sources);
	const kept: SearchSource[] = [];
	let counted = 0;
	for (const source of sources) {
		if (counted >= limit) break;
		kept.push(source);
		if (matching.has(source)) counted++;
	}
	return kept;
}

/** Map a Groq chat completion that ran `browser_search`; `query`'s constraints decide what counts toward `limit`. */
function parseGroqBrowserSearch(payload: unknown, limit: number, query?: StructuredQuery): SearchResponse {
	const response = asRecord(payload);
	const choices = response?.choices;
	const message = Array.isArray(choices) ? asRecord(asRecord(choices[0])?.message) : null;
	if (!message) throw new SearchProviderError("groq", "Groq returned an invalid chat completion", 502);
	const executedTools = Array.isArray(message.executed_tools) ? message.executed_tools : [];
	const searches = executedTools.filter(tool => {
		const record = asRecord(tool);
		const action = record?.name ?? record?.type;
		return typeof action === "string" && SEARCH_ACTIONS[action] === true;
	}).length;
	const usage = asRecord(response?.usage);
	const parsedUsage: SearchUsage = {};
	if (typeof usage?.prompt_tokens === "number") parsedUsage.inputTokens = usage.prompt_tokens;
	if (typeof usage?.completion_tokens === "number") parsedUsage.outputTokens = usage.completion_tokens;
	if (typeof usage?.total_tokens === "number") parsedUsage.totalTokens = usage.total_tokens;
	if (searches > 0) parsedUsage.searchRequests = searches;
	return {
		provider: "groq",
		answer: typeof message.content === "string" ? message.content.trim() || undefined : undefined,
		sources: capSources(executedToolSources(executedTools), limit, query),
		usage: Object.keys(parsedUsage).length > 0 ? parsedUsage : undefined,
		model: normalizeSearchText(response?.model),
		requestId: normalizeSearchText(response?.id),
		authMode: "api_key",
	};
}

/** Run one Groq chat completion with the built-in `browser_search` tool. */
export async function searchGroq(
	params: ModelSearchParams,
	keep: (secret: string) => string = secret => secret,
): Promise<SearchResponse> {
	if (!supportsBrowserSearch(params.model.baseUrl)) {
		throw new SearchProviderError(
			"groq",
			"Groq browser_search is not available on this model's endpoint; regional and sovereign Groq endpoints do not offer it",
			400,
		);
	}
	if (!/(?:^|\/)gpt-oss/.test(params.model.id)) {
		throw new SearchProviderError("groq", `Groq searches only with its GPT-OSS models, not ${params.model.id}`, 400);
	}
	const limit = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const response = await (params.fetch ?? fetch)(
				`${params.model.baseUrl.replace(/\/+$/, "")}/chat/completions`,
				{
					method: "POST",
					headers: {
						...configuredHeaders,
						Authorization: `Bearer ${keep(apiKey)}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(buildRequestBody(params, parsed)),
					signal: withHardTimeout(params.signal, params.timeoutMs),
				},
			);
			if (!response.ok) {
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("groq", response.status, errorText) ??
					new SearchProviderError(
						"groq",
						`Groq browser search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("groq", "Groq returned invalid JSON", 502);
			}
			return parseGroqBrowserSearch(payload, limit, parsed);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Groq credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}
