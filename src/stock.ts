/**
 * Registration on an omp without `registerSearchProvider`. Its `web_search`
 * takes no engines from extensions, so every standalone engine is reached
 * through one tool of this extension, with the rules omp applies to its own
 * engines: credentials, `providers.webKeyless`, the search timeout, offline
 * mode and the query's constraints. Searches on a model provider's own models
 * stay in `web_search`, through the provider's `webSearch` hook.
 */
import type { ApiKey } from "@oh-my-pi/pi-ai/auth-retry";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { settings as hostSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { truncate, untilAborted } from "@oh-my-pi/pi-utils";
import type { ModelSearchParams, SearchContext, SearchDefinition, SearchHost } from "./hook";
import { withAuth } from "./host-root";
import { registerProviders } from "./register";
import { applyQueryConstraints, parseSearchQuery, scopeConstraints } from "./search/query";
import { SEARCH_LABELS, type SearchParams, SearchProviderError, type SearchResponse } from "./search/types";

export const SEARCH_TOOL = "omp_search";

/** Name the plugin's settings are stored under. */
const PLUGIN = "omp-search";
const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 300;
const MAX_SNIPPET_CHARS = 240;

type ProviderConfig = Parameters<ExtensionAPI["registerProvider"]>[1];

interface ToolParams extends Pick<SearchParams, "query" | "recency" | "limit"> {
	provider: string;
}

interface SearchToolDetails {
	response?: SearchResponse;
	error?: string;
}

interface SearchToolResult {
	content: { type: "text"; text: string }[];
	details: SearchToolDetails;
	isError?: boolean;
}

/** Effective value of one of omp's settings; `undefined` in an SDK host that never loaded them. */
export function hostSetting(id: string): unknown {
	try {
		return lookup(id)?.get(hostSettings);
	} catch {
		return undefined;
	}
}

function searchTimeoutMs(): number {
	const seconds = hostSetting("providers.webSearchTimeoutSeconds");
	const valid = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0;
	return Math.ceil(Math.min(valid ? seconds : DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS) * 1_000);
}

interface Configuration {
	context: SearchContext;
	keys: ReadonlyMap<string, ApiKey>;
	/** What to set for each required key that was not found. */
	missing: string[];
}

/** Finds an engine's keys: one omp holds under the credential's id, else the environment variable. */
async function configure(id: string, definition: SearchDefinition, ctx: ExtensionContext): Promise<Configuration> {
	const settings = await getPluginSettings(PLUGIN, ctx.cwd);
	const { modelRegistry } = ctx;
	const keys = new Map<string, ApiKey>();
	const missing: string[] = [];
	for (const { id: keyId = id, env = [], url, optional } of [definition.credentials ?? []].flat()) {
		const names = [env].flat();
		if (modelRegistry.authStorage.keys.source(keyId) !== undefined) {
			keys.set(keyId, modelRegistry.resolver(keyId, { sessionId: ctx.sessionManager.getSessionId() }));
			continue;
		}
		const value = names.map(name => process.env[name]?.trim()).find(Boolean);
		if (value) keys.set(keyId, value);
		else if (!optional) missing.push(`${names.join(" or ")}${url ? ` (${url})` : ""}`);
	}
	return { context: { settings, hasApiKey: keys.size > 0, apiKeys: new Set(keys.keys()) }, keys, missing };
}

/** Why the engine may not search now, or `undefined` when it may. */
async function refusal(definition: SearchDefinition, { context, missing }: Configuration): Promise<string | undefined> {
	const { label, keyless } = definition;
	if (hostSetting("models.offline") === true) return `${label} is not available in offline mode.`;
	if (missing.length > 0) return `${label} needs an API key. Set ${missing.join(", ")}.`;
	if ((await definition.isAvailable?.(context)) === false) {
		return `${label} is not available: an environment variable or program it needs is missing.`;
	}
	const withoutKey = (typeof keyless === "function" ? keyless(context) : keyless) ?? !context.hasApiKey;
	if (withoutKey && hostSetting("providers.webKeyless") === false) {
		return `${label} would search without a key of yours, and providers.webKeyless is off.`;
	}
	return undefined;
}

function render(response: SearchResponse, notes: readonly string[]): string {
	const parts = notes.map(note => `Note: ${note}`);
	if (response.answer?.trim()) parts.push(response.answer);
	for (const [index, { title, url, publishedDate, snippet }] of response.sources.entries()) {
		parts.push(`[${index + 1}] ${title}${publishedDate ? ` (${publishedDate})` : ""}\n    ${url}`);
		if (snippet) parts.push(`    ${truncate(snippet, MAX_SNIPPET_CHARS)}`);
	}
	if (response.relatedQuestions?.length) {
		parts.push("\n## Related", ...response.relatedQuestions.map(question => `- ${question}`));
	}
	return parts.join("\n");
}

function failed(message: string): SearchToolResult {
	return { content: [{ type: "text", text: `Error: ${message}` }], details: { error: message }, isError: true };
}

async function runSearch(
	id: string,
	definition: SearchDefinition,
	{ query, recency, limit }: ToolParams,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<SearchToolResult> {
	signal?.throwIfAborted();
	const { label } = definition;
	const configuration = await configure(id, definition, ctx);
	const refused = await refusal(definition, configuration);
	if (refused) return failed(refused);

	const { context, keys } = configuration;
	const parsedQuery = parseSearchQuery(query);
	const timeoutMs = searchTimeoutMs();
	const timeout = AbortSignal.timeout(timeoutMs);
	const searchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let response: SearchResponse;
	try {
		const result = await untilAborted(searchSignal, () =>
			definition.search({
				...context,
				query,
				parsedQuery,
				recency,
				limit,
				timeoutMs,
				signal: searchSignal,
				withApiKey: (attempt, keyId) =>
					withAuth(keyId === undefined ? keys.values().next().value : keys.get(keyId), attempt, {
						signal: searchSignal,
						missingKeyMessage: `${label} has no API key${keyId ? ` for ${keyId}` : ""}.`,
					}),
			}),
		);
		response = { ...result, provider: id };
	} catch (error) {
		// A cancelled call ends as cancelled, never as a failed search.
		signal?.throwIfAborted();
		if (timeout.aborted) return failed(`${label} timed out after ${timeoutMs / 1_000}s.`);
		return failed(error instanceof Error ? error.message : String(error));
	}

	const notes: string[] = [];
	if (parsedQuery.hasConstraints && response.sources.length > 0) {
		const found = response.sources;
		const { sources, dropped } = applyQueryConstraints(found, parsedQuery);
		response = { ...response, sources };
		notes.push(...dropped.map(constraint => `no results matched \`${constraint}\`; the constraint was relaxed`));
		const scope = scopeConstraints(parsedQuery);
		if (scope && sources.length === 0) {
			const text = `No results from ${label} matched \`${scope.label}\`.`;
			return { content: [{ type: "text", text }], details: { response: { provider: id, sources } } };
		}
		if (scope && response.answer?.trim() && !found.every(source => scope.matches(source))) {
			notes.push(`sources outside \`${scope.label}\` were removed; the answer text may still draw on them`);
		}
	}
	const text = render(response, notes) || `${label} found no results.`;
	return { content: [{ type: "text", text }], details: { response } };
}

function registerSearchTool(pi: ExtensionAPI, engines: ReadonlyMap<string, SearchDefinition>): void {
	const { zod: z } = pi;
	const list = [...engines].map(([id, { label, description }]) => `- ${id}: ${description ?? label}`);
	pi.registerTool({
		name: SEARCH_TOOL,
		label: "Specialised Search",
		description: [
			"Search one specialised source: filings, news, academic papers, Google verticals, library documentation or the user's own search servers. For general web questions use web_search.",
			"The query takes site:, -site:, after:, before: and quoted phrases. A failed search is reported, never sent to another provider.",
			"Providers:",
			...list,
		].join("\n"),
		parameters: z.object({
			provider: z.enum([...engines.keys()] as [string, ...string[]]).describe("Source to search"),
			query: z.string().describe("Search query"),
			recency: z.enum(["day", "week", "month", "year"]).describe("Only results from this period").optional(),
			limit: z.number().describe("Most results to return").optional(),
		}),
		approval: "read",
		// omp validates the arguments against `parameters` first, so `provider` is a registered id.
		execute: (_toolCallId, params: ToolParams, signal, _onUpdate, ctx) =>
			runSearch(params.provider, engines.get(params.provider)!, params, signal, ctx),
	});
}

/** Registers the search tool and, where omp has the hook for it, the model providers' own searches. */
export function registerOnStockHost(pi: ExtensionAPI): void {
	const engines = new Map<string, SearchDefinition>();
	// An omp that can answer this also runs a provider's `webSearch`. One that cannot might ignore the
	// hook and send the search to the backend the rule names.
	const runsModelSearches = pi.supportsCatalogRule?.("web-search") === true;
	registerProviders({
		registerSearchProvider: (id, definition) => {
			engines.set(id, definition);
		},
		registerProvider: (name, { webSearch }) => {
			if (!runsModelSearches) return;
			const config = {
				// Marks the provider's models as able to search. This omp knows only its own backends' names
				// there; `webSearch` replaces the backend's request, so the name affects labels alone.
				rules: { "web-search": "openai" },
				// Stock omp rebuilds bundled models for request overrides. An empty header map merges
				// with existing headers without overriding the provider's authHeader setting.
				headers: {},
				webSearch: async (params: ModelSearchParams) => {
					const response = await webSearch(params);
					// omp would reject this too, but under the name of the backend above.
					if (response.sources.length === 0 && !response.citations?.length) {
						const { provider } = response;
						throw new SearchProviderError(provider, `${SEARCH_LABELS[provider] ?? provider} returned no sources`, 204);
					}
					return response;
				},
			};
			pi.registerProvider(name, config as unknown as ProviderConfig);
		},
		logger: pi.logger,
		registerSearchReranker: (pi as Partial<SearchHost>).registerSearchReranker?.bind(pi),
	});
	registerSearchTool(pi, engines);
}
