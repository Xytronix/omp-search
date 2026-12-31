/** Loads the engines of `providers.mcpSearch` and fakes the servers they talk to. */
import type { SearchDefinition, SearchHost } from "../src/hook";
import { registerMcpSearch } from "../src/mcp/index";
import { parseSearchQuery } from "../src/search/query";
import type { FetchImpl, SearchParams } from "../src/search/types";

export const MCP_URL = "https://mcp.test/mcp";
export const SESSION = "session-id-fake";

export function mcpConfig(engines: Record<string, unknown>): string {
	return JSON.stringify({ providers: { mcpSearch: engines } });
}

export function loadMcp(refused: readonly string[] = []) {
	const engines = new Map<string, SearchDefinition>();
	const errors: string[] = [];
	const host: SearchHost = {
		registerSearchProvider: (id, definition) => {
			if (refused.includes(id)) throw new Error(`search provider "${id}" is built in`);
			engines.set(id, definition);
		},
		registerProvider: () => {},
		logger: { error: message => errors.push(message) },
	};
	registerMcpSearch(host);
	return { engines, errors };
}

const CONTEXT = { settings: {}, hasApiKey: false, apiKeys: new Set<string>() };

export async function isMcpOffered(id: string): Promise<boolean> {
	return (await loadMcp().engines.get(id)!.isAvailable?.(CONTEXT)) ?? true;
}

export function runMcp(engine: SearchDefinition, options: Partial<SearchParams> = {}) {
	const { query = "bun release", timeoutMs = 4_000, signal, ...params } = options;
	const timeout = AbortSignal.timeout(timeoutMs);
	return engine.search({
		...params,
		...CONTEXT,
		query,
		parsedQuery: parseSearchQuery(query),
		timeoutMs,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		withApiKey: async () => {
			throw new Error("No API key");
		},
	});
}

export interface Exchange {
	method: string;
	url: string;
	headers: Headers;
	body: any;
	signal?: AbortSignal | null;
}

export const HIT = { title: "Guide", url: "https://docs.example.com/guide", snippet: "How to" };

export function rpcResult(exchange: Exchange, result: unknown, headers?: Record<string, string>): Response {
	return Response.json({ jsonrpc: "2.0", id: exchange.body.id, result }, { headers });
}

/** What a session with `calls` did, as JSON-RPC methods or, without a body, HTTP methods. */
export function steps(calls: readonly Exchange[]): string[] {
	return calls.map(({ method, body }) => body?.method ?? (body ? "reply" : method));
}

/**
 * An MCP server with a session and the tool `find`. `answer` may take over any
 * exchange; what it leaves alone gets the ordinary reply.
 */
export function mcpServer(
	answer: (exchange: Exchange) => Response | Promise<Response> | undefined = () => undefined,
): FetchImpl & { calls: Exchange[] } {
	const calls: Exchange[] = [];
	const impl: FetchImpl = async (input, init) => {
		init?.signal?.throwIfAborted();
		const exchange: Exchange = {
			method: init?.method ?? "GET",
			url: String(input),
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			signal: init?.signal,
		};
		calls.push(exchange);
		const special = await answer(exchange);
		if (special) return special;
		switch (exchange.body?.method) {
			case "initialize":
				return rpcResult(
					exchange,
					{ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } },
					{ "Mcp-Session-Id": SESSION },
				);
			case "tools/list":
				return rpcResult(exchange, {
					tools: [
						{
							name: "find",
							inputSchema: {
								type: "object",
								properties: { q: { type: "string" }, count: { type: "integer" }, since: { type: "string" } },
							},
						},
					],
				});
			case "tools/call":
				return rpcResult(exchange, { content: [], structuredContent: { items: [HIT] } });
			default:
				return new Response(null, { status: exchange.method === "DELETE" ? 204 : 202 });
		}
	};
	return Object.assign(impl, { calls });
}
