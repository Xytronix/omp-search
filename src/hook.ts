/**
 * The parts of omp's extension API this extension registers with, written out
 * here because the published omp packages do not declare `registerSearchProvider`.
 * `./stock` implements the same interface for an omp without it.
 */
import type { SearchParams, SearchResponse } from "./search/types";
import type { ApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";

interface SearchCredential {
	/** Id the key is stored under (`/login <id>`); default: the engine's id. */
	id?: string;
	/** Environment variables, first set one wins. */
	env?: string | readonly string[];
	/** Page where the user gets a key. */
	url?: string;
	/** The engine also works without this key. */
	optional?: boolean;
}

export interface SearchContext {
	settings: Readonly<Record<string, unknown>>;
	/** Whether any key was found. */
	hasApiKey: boolean;
	/** Ids of the credentials found. */
	apiKeys: ReadonlySet<string>;
}

export interface SearchRequest extends SearchContext, SearchParams {
	signal: AbortSignal;
	timeoutMs: number;
	/** Runs `attempt` with the key, again with a refreshed one on 401/403; rejects without a key. */
	withApiKey<T>(attempt: (apiKey: string) => Promise<T>, credentialId?: string): Promise<T>;
}

export interface SearchDefinition {
	label: string;
	description?: string;
	credentials?: SearchCredential | readonly SearchCredential[];
	keyless?: boolean | ((context: SearchContext) => boolean);
	isAvailable?(context: SearchContext): boolean | Promise<boolean>;
	search(request: SearchRequest): Promise<Omit<SearchResponse, "provider">>;
}

/** What omp passes to `webSearch` for a search on a chat model of the provider. */
export interface ModelSearchParams extends SearchParams {
	systemPrompt: string;
	maxOutputTokens?: number;
	temperature?: number;
	thinkingLevel?: string;
	sessionId?: string;
	model: { id: string; provider: string; baseUrl: string; requestModelId?: string };
	modelRegistry: {
		resolver(model: ModelSearchParams["model"], sessionId?: string): ApiKeyResolver;
		resolveModelHeaders(
			model: ModelSearchParams["model"],
			signal?: AbortSignal,
		): Promise<Record<string, string> | undefined>;
	};
}

export interface SearchHost {
	registerSearchProvider(id: string, definition: SearchDefinition): void;
	registerProvider(
		name: string,
		config: { rules: { "web-search": "extension" }; webSearch(params: ModelSearchParams): Promise<SearchResponse> },
	): void;
	logger: { error(message: string): void };
	/**
	 * Orders the merged results of omp's own `web_search` before they are cut to the limit. Returns 0-based
	 * indices into `sources`, best first, all or some of them; an empty list keeps the order. Absent on an
	 * omp without this hook.
	 */
	registerSearchReranker?(
		rerank: (request: {
			query: string;
			sources: readonly { title: string; url: string; snippet?: string }[];
			signal: AbortSignal;
		}) => Promise<number[]>,
	): void;
}
