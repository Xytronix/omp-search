import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { ModelSearchParams, SearchDefinition, SearchHost, SearchRequest } from "../src/hook";
import { clearPapersCache } from "../src/providers/papers/index";
import { resetGdeltRequestSlotsForTests } from "../src/providers/gdelt";
import { registerProviders } from "../src/register";
import { parseSearchQuery } from "../src/search/query";
import type { FetchImpl, SearchParams, SearchResponse } from "../src/search/types";

const ENV = [
	"BIFROST_MCP_ENDPOINT",
	"BIFROST_MCP_URL",
	"BIFROST_MCP_API_KEY",
	"BIFROST_API_KEY",
	"BIFROST_SERPAPI_ENGINE",
	"FIRECRAWL_BASE_URL",
	"FIRECRAWL_API_URL",
	"PAPERS_SOURCES",
	"PAPERS_EMAIL",
	"SEC_EDGAR_USER_AGENT",
];

export const GATEWAY_KEY = "gateway-key-fake";
export const GATEWAY_URL = "https://gateway.test/mcp";

export function useGateway(): void {
	process.env.BIFROST_MCP_ENDPOINT = GATEWAY_URL;
	process.env.BIFROST_MCP_API_KEY = GATEWAY_KEY;
}

/** Gives each test an empty omp home and none of the machine's own settings. */
export function isolate(): { writeConfig(yaml: string): void } {
	const saved = new Map(ENV.map(name => [name, process.env[name]]));
	const previous = getAgentDir();
	let dir = "";
	beforeAll(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-search-"));
		setAgentDir(dir);
	});
	beforeEach(() => {
		for (const name of ENV) delete process.env[name];
		clearPapersCache();
		resetGdeltRequestSlotsForTests();
	});
	afterEach(() => fs.rmSync(path.join(dir, "config.yml"), { force: true }));
	afterAll(() => {
		setAgentDir(previous);
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { writeConfig: yaml => fs.writeFileSync(path.join(dir, "config.yml"), yaml) };
}

export interface FakeHost {
	engines: Map<string, SearchDefinition>;
	modelSearches: Map<string, (params: ModelSearchParams) => Promise<SearchResponse>>;
	errors: string[];
}

/** Registers the extension's providers with a host that behaves as omp documents the API. */
export function load(refused: readonly string[] = []): FakeHost {
	const loaded: FakeHost = { engines: new Map(), modelSearches: new Map(), errors: [] };
	const host: SearchHost = {
		registerSearchProvider: (id, definition) => {
			if (refused.includes(id)) throw new Error(`search provider "${id}" is built in`);
			loaded.engines.set(id, definition);
		},
		registerProvider: (name, config) => {
			loaded.modelSearches.set(name, config.webSearch);
		},
		logger: { error: message => loaded.errors.push(message) },
	};
	registerProviders(host);
	return loaded;
}

function context(id: string, definition: SearchDefinition, keys: Readonly<Record<string, string>>) {
	const credentials = [definition.credentials ?? []].flat();
	const found = credentials.map(credential => credential.id ?? id).filter(credential => keys[credential]);
	return { settings: {}, hasApiKey: found.length > 0, apiKeys: new Set(found), credentials, found };
}

export async function isOffered(id: string, keys: Readonly<Record<string, string>> = {}): Promise<boolean> {
	const definition = load().engines.get(id)!;
	const { credentials, ...rest } = context(id, definition, keys);
	const complete = credentials.every(credential => credential.optional || rest.apiKeys.has(credential.id ?? id));
	return complete && ((await definition.isAvailable?.(rest)) ?? true);
}

export function isKeyless(id: string, keys: Readonly<Record<string, string>> = {}): boolean {
	const definition = load().engines.get(id)!;
	const { keyless } = definition;
	return typeof keyless === "function" ? keyless(context(id, definition, keys)) : keyless === true;
}

export interface RunOptions extends Partial<SearchParams> {
	keys?: Readonly<Record<string, string>>;
	settings?: Record<string, unknown>;
}

/** Searches with a registered engine the way omp calls it. */
export async function search(id: string, fetch: FetchImpl, options: RunOptions = {}) {
	const { keys = {}, settings = {}, signal, timeoutMs = 5_000, query = "bun release", ...params } = options;
	const definition = load().engines.get(id)!;
	const { found, ...rest } = context(id, definition, keys);
	const timeout = AbortSignal.timeout(timeoutMs);
	const request: SearchRequest = {
		...params,
		...rest,
		settings,
		query,
		parsedQuery: parseSearchQuery(query),
		timeoutMs,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		fetch,
		withApiKey: async (attempt, credentialId = found[0]) => {
			const key = credentialId && keys[credentialId];
			if (!key) throw new Error(`No API key for ${credentialId ?? id}`);
			return attempt(key);
		},
	};
	return definition.search(request);
}

export const MODELS: Readonly<Record<string, { id: string; baseUrl: string }>> = {
	mistral: { id: "mistral-large-latest", baseUrl: "https://api.mistral.ai/v1" },
	groq: { id: "openai/gpt-oss-120b", baseUrl: "https://api.groq.com/openai/v1" },
	moonshot: { id: "kimi-k3", baseUrl: "https://api.moonshot.ai/v1" },
	"minimax-code": { id: "MiniMax-M4", baseUrl: "https://api.minimax.io/anthropic" },
	"minimax-code-cn": { id: "MiniMax-M4", baseUrl: "https://api.minimaxi.com/anthropic" },
	venice: { id: "venice-uncensored", baseUrl: "https://api.venice.ai/api/v1" },
	qianfan: { id: "ernie-5.0", baseUrl: "https://qianfan.baidubce.com/v2" },
};

export interface ModelRunOptions extends Partial<SearchParams> {
	/** The provider's key; `null` for none. */
	key?: string | null;
	model?: Partial<ModelSearchParams["model"]>;
	thinkingLevel?: string;
}

/** Searches with a model provider's own search the way omp calls it. */
export async function modelSearch(provider: string, fetch: FetchImpl, options: ModelRunOptions = {}) {
	const { key = "model-key-fake", model, query = "bun release", ...params } = options;
	return load().modelSearches.get(provider)!({
		query,
		parsedQuery: parseSearchQuery(query),
		systemPrompt: "Search the web.",
		timeoutMs: 5_000,
		...params,
		fetch,
		model: { ...MODELS[provider]!, provider, ...model },
		modelRegistry: {
			resolver: () => async () => key ?? undefined,
			resolveModelHeaders: async () => ({ "X-Configured": "yes" }),
		},
	});
}

export interface Call {
	url: URL;
	headers: Headers;
	body: any;
}

/** A fetch that records its calls and answers each with `reply`. */
export function answering(reply: (call: Call) => Response | Promise<Response>): FetchImpl & { calls: Call[] } {
	const calls: Call[] = [];
	const impl: FetchImpl = async (input, init) => {
		init?.signal?.throwIfAborted();
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		const call = {
			url: new URL(input instanceof Request ? input.url : input),
			headers: new Headers(init?.headers),
			body,
		};
		calls.push(call);
		return reply(call);
	};
	return Object.assign(impl, { calls });
}

/** A server that never answers; only the request's signal ends it. */
export const hanging: FetchImpl = (_input, init) => {
	const { promise, reject } = Promise.withResolvers<Response>();
	const signal = init?.signal;
	if (signal?.aborted) reject(signal.reason);
	signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	return promise;
};

/** The gateway's reply to a tool call that returned `value`. */
export function gatewayReply(value: unknown): Response {
	const text = `Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n\nEnvironment: starlark`;
	return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
}

export async function failure(run: Promise<unknown>): Promise<Error & { status?: number }> {
	try {
		await run;
	} catch (error) {
		return error as Error;
	}
	throw new Error("the search did not fail");
}
