/** Searches on an MCP server over streamable HTTP. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SearchParams } from "../src/search/types";
import { failure, isolate } from "./helpers";
import { type Exchange, HIT, loadMcp, MCP_URL, mcpConfig, mcpServer, rpcResult, runMcp, SESSION, steps } from "./mcp-helpers";

const { writeConfig } = isolate();
const TOKEN = "token-fake-1234";
const ENGINE = {
	label: "Team Docs",
	url: MCP_URL,
	headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" },
	tool: "find",
	args: { q: "{query}", count: "{limit}", since: "{recency}" },
	results: { path: "items" },
};

beforeEach(() => {
	process.env.MCP_TEST_TOKEN = TOKEN;
});
afterEach(() => {
	delete process.env.MCP_TEST_TOKEN;
});

function engine(changes: Record<string, unknown> = {}) {
	writeConfig(mcpConfig({ docs: { ...ENGINE, ...changes } }));
	const { engines, errors } = loadMcp();
	expect(errors).toEqual([]);
	return engines.get("docs")!;
}

const onCall = (reply: (exchange: Exchange) => Response | Promise<Response>) =>
	mcpServer(exchange => (exchange.body?.method === "tools/call" ? reply(exchange) : undefined));

const events = (...chunks: string[]) =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			},
		}),
		{ headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
	);

it("opens a session, calls the tool and ends the session", async () => {
	const fetch = mcpServer();
	const docs = engine();
	const response = await runMcp(docs, { fetch, query: 'install "bun"', limit: 3 });
	expect(response).toMatchObject({ sources: [HIT], authMode: "mcp" });
	expect(steps(fetch.calls)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call", "DELETE"]);
	expect(fetch.calls[3]!.body.params).toEqual({ name: "find", arguments: { q: 'install "bun"', count: 3 } });

	const [first, ...later] = fetch.calls;
	expect(first!.headers.has("mcp-session-id")).toBe(false);
	for (const { headers } of later) {
		expect(headers.get("mcp-session-id")).toBe(SESSION);
		expect(headers.get("mcp-protocol-version")).toBe("2025-06-18");
	}
	for (const { headers, url } of fetch.calls) {
		expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		expect(url).toBe(MCP_URL);
	}

	fetch.calls.length = 0;
	await runMcp(docs, { fetch });
	expect(steps(fetch.calls)).not.toContain("tools/list");
});

it("reads the answer from an event stream among other messages", async () => {
	const fetch = onCall(({ body }) => {
		const answer = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { items: [HIT] } } });
		return events(
			': keep-alive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\n',
			'data: {"jsonrpc":"2.0","id":"p1","method":"ping"}\n\n',
			`data: {"jsonrpc":"2.0","id":999,"result":{"structuredContent":{"items":[]}}}\n\n`,
			`event: message\ndata: ${answer.slice(0, 40)}`,
			`${answer.slice(40)}\n\n`,
		);
	});
	expect((await runMcp(engine(), { fetch })).sources).toMatchObject([HIT]);
	const reply = fetch.calls.find(({ body }) => body && !body.method);
	expect(reply!.body).toEqual({ jsonrpc: "2.0", id: "p1", result: {} });
});

it("resumes a stream that was closed before the answer", async () => {
	let callId = 0;
	const fetch = mcpServer(({ method, body }) => {
		if (body?.method === "tools/call") {
			callId = body.id;
			return events("id: event-7\nretry: 100\ndata:\n\n");
		}
		if (method !== "GET") return undefined;
		const answer = { jsonrpc: "2.0", id: callId, result: { structuredContent: { items: [HIT] } } };
		return events(`data: ${JSON.stringify(answer)}\n\n`);
	});
	expect((await runMcp(engine(), { fetch })).sources).toHaveLength(1);
	const resumed = fetch.calls.find(({ method }) => method === "GET")!;
	expect(resumed.headers.get("last-event-id")).toBe("event-7");
	expect(resumed.headers.get("mcp-session-id")).toBe(SESSION);
});

it("starts one new session when the server has ended the old one", async () => {
	let ended = false;
	const once = onCall(exchange => {
		if (ended) return rpcResult(exchange, { structuredContent: { items: [HIT] } });
		ended = true;
		return new Response(null, { status: 404 });
	});
	expect((await runMcp(engine(), { fetch: once })).sources).toHaveLength(1);
	expect(steps(once.calls).filter(step => step === "initialize")).toHaveLength(2);

	const always = onCall(() => new Response(null, { status: 404 }));
	expect((await failure(runMcp(engine(), { fetch: always }))).status).toBe(404);
	expect(steps(always.calls).filter(step => step === "tools/call")).toHaveLength(2);
});

it("speaks the revision without a handshake to a server that has only that", async () => {
	const fetch = mcpServer(exchange => {
		const { body } = exchange;
		if (body?.method === "initialize") {
			const error = { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } };
			return Response.json({ jsonrpc: "2.0", id: body.id, error }, { status: 400 });
		}
		if (body?.method === "server/discover") return rpcResult(exchange, { supportedVersions: ["2026-07-28"] });
		if (body?.method !== "tools/list") return undefined;
		const properties = { q: { type: "string", "x-mcp-header": "Query" }, count: {}, since: {} };
		return rpcResult(exchange, { tools: [{ name: "find", inputSchema: { type: "object", properties } }] });
	});
	const docs = engine();
	await runMcp(docs, { fetch, query: "größe" });
	expect(steps(fetch.calls)).toEqual(["initialize", "server/discover", "tools/list", "tools/call"]);
	const { headers, body } = fetch.calls[3]!;
	expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
	expect(headers.get("mcp-method")).toBe("tools/call");
	expect(headers.get("mcp-name")).toBe("find");
	expect(headers.get("mcp-param-query")).toBe(`=?base64?${Buffer.from("größe").toString("base64")}?=`);
	expect(body.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");

	fetch.calls.length = 0;
	await runMcp(docs, { fetch });
	expect(steps(fetch.calls)).toEqual(["tools/call"]);
});

it("refuses a protocol revision it does not know", async () => {
	const fetch = mcpServer(exchange =>
		exchange.body?.method === "initialize" ? rpcResult(exchange, { protocolVersion: "1999-01-01" }) : undefined,
	);
	expect((await failure(runMcp(engine(), { fetch }))).message).toContain("none of the supported MCP revisions");
	expect(steps(fetch.calls)).toEqual(["initialize"]);
});

it("does not follow a redirect", async () => {
	const reached: string[] = [];
	const other = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: request => {
			reached.push(request.headers.get("authorization") ?? "");
			return new Response();
		},
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => Response.redirect(`http://127.0.0.1:${other.port}/mcp`, 307),
	});
	try {
		const error = await failure(runMcp(engine({ url: `http://127.0.0.1:${server.port}/mcp` })));
		expect(error.message).toContain("redirect");
		expect(reached).toEqual([]);
	} finally {
		await Promise.all([server.stop(true), other.stop(true)]);
	}
});

describe("a failure", () => {
	const leak = `denied for ${"x".repeat(270)} Bearer ${TOKEN} in ${SESSION} at ${MCP_URL}`;
	it.each<[string, (exchange: Exchange) => Response, number]>([
		["of the tool", exchange => rpcResult(exchange, { isError: true, content: [{ type: "text", text: leak }] }), 502],
		[
			"of the request",
			({ body }) => Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: leak } }),
			400,
		],
		["of the server", () => Response.json({ error: { code: -32603, message: leak } }, { status: 500 }), 500],
		["in the result", exchange => rpcResult(exchange, { structuredContent: { error: leak } }), 502],
		["that is prose", exchange => rpcResult(exchange, { content: [{ type: "text", text: leak }] }), 502],
	])("%s is reported without secrets", async (_what, reply, status) => {
		const error = await failure(runMcp(engine(), { fetch: onCall(reply) }));
		expect(error.status).toBe(status);
		expect(error.message).toContain("denied for");
		// The message is cut in the middle of the token, so its start must not show either.
		expect(error.message).not.toContain(TOKEN.slice(0, 5));
		expect(error.message).not.toContain(SESSION.slice(0, 9));
		expect(error.message).not.toContain("mcp.test");
	});

	it("to authorize keeps its status", async () => {
		const fetch = mcpServer(() => new Response("no", { status: 401 }));
		expect((await failure(runMcp(engine(), { fetch }))).status).toBe(401);
	});

	it("names an argument the tool does not take, before calling it", async () => {
		const fetch = mcpServer();
		const error = await failure(runMcp(engine({ args: { q: "{query}", lang: "en" } }), { fetch }));
		expect(error.status).toBe(400);
		expect(error.message).toContain("takes no lang argument");
		expect(steps(fetch.calls)).not.toContain("tools/call");
	});

	it("names a tool the server does not have", async () => {
		const error = await failure(runMcp(engine({ tool: "lookup" }), { fetch: mcpServer() }));
		expect(error.status).toBe(404);
		expect(error.message).toContain("does not offer the tool lookup");
	});
});

describe("a call that never answers", () => {
	const stalled = () => {
		const called = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		const fetch = mcpServer(({ method, body, signal }) => {
			if (method === "DELETE") ended.resolve();
			if (body?.method !== "tools/call") return undefined;
			called.resolve();
			const { promise, reject } = Promise.withResolvers<Response>();
			signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
			return promise;
		});
		return { fetch, called: called.promise, ended: ended.promise };
	};

	it("is cancelled on the server when the user stops the search", async () => {
		const { fetch, called, ended } = stalled();
		const controller = new AbortController();
		const failed = failure(runMcp(engine(), { fetch, signal: controller.signal }));
		await called;
		controller.abort();
		expect((await failed).name).toBe("AbortError");
		await ended;
		const call = fetch.calls.find(({ body }) => body?.method === "tools/call")!;
		const cancelled = fetch.calls.find(({ body }) => body?.method === "notifications/cancelled")!;
		expect(cancelled.body.params.requestId).toBe(call.body.id);
	});

	it("ends at the timeout", async () => {
		const { fetch, ended } = stalled();
		expect((await failure(runMcp(engine(), { fetch, timeoutMs: 100 }))).name).toBe("TimeoutError");
		await ended;
	});
});

describe("an answer without end", () => {
	const endless = (type: string) => {
		const state = { sent: 0, cancelled: false };
		const chunk = new Uint8Array(256 * 1024).fill(0x20);
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				state.sent += chunk.byteLength;
				controller.enqueue(chunk);
			},
			cancel() {
				state.cancelled = true;
			},
		});
		return { state, response: new Response(body, { headers: { "Content-Type": type } }) };
	};

	it.each(["application/json", "text/event-stream"])("is cut off as %s", async type => {
		const { state, response } = endless(type);
		const error = await failure(runMcp(engine(), { fetch: onCall(() => response) }));
		expect(error.message).toContain("more than 4 MiB");
		expect(state.cancelled).toBe(true);
		expect(state.sent).toBeLessThan(6 * 1024 * 1024);
	});
});

describe("the hits", () => {
	const text = (...texts: string[]) => ({ content: texts.map(entry => ({ type: "text", text: entry })) });
	const other = { ...HIT, url: "https://docs.example.com/other" };
	const list = { results: {} };

	it.each<[string, Record<string, unknown>, unknown, number]>([
		["JSON text", {}, text(JSON.stringify({ items: [HIT] })), 1],
		["one text part per hit", list, text(JSON.stringify(HIT), JSON.stringify(other)), 2],
		["a single hit in a text part", list, text(JSON.stringify(HIT)), 1],
		["a wrapped list", list, { structuredContent: { result: [HIT, other] } }, 2],
		["a bare structured list", list, { structuredContent: [HIT, other] }, 2],
		[
			"text records",
			{ results: { format: "records" } },
			text(`title: Guide\nurl: ${HIT.url}\nsnippet: How\n  to\n\ntitle: Guide\nurl: ${other.url}\nsnippet: How to`),
			2,
		],
	])("are read from %s", async (_what, changes, result, count) => {
		const fetch = onCall(exchange => rpcResult(exchange, result));
		const { sources } = await runMcp(engine(changes), { fetch });
		expect(sources).toHaveLength(count);
		expect(sources[0]).toMatchObject(HIT);
	});

	it("are missing from an empty answer, which is no failure of the server", async () => {
		const fetch = onCall(exchange => rpcResult(exchange, { content: [] }));
		expect((await failure(runMcp(engine(), { fetch }))).status).toBe(204);
	});
});

it("reads renamed fields and the answer a configured result names", async () => {
	const results = { path: "items", title: "name", url: "link", snippet: "text", answer: "summary" };
	const fetch = onCall(exchange =>
		rpcResult(exchange, {
			structuredContent: { summary: "Short answer", items: [{ name: HIT.title, link: HIT.url, text: HIT.snippet }] },
		}),
	);
	const response = await runMcp(engine({ results }), { fetch });
	expect(response.answer).toBe("Short answer");
	expect(response.sources).toMatchObject([HIT]);
});

it("puts a filter into its own argument and refuses an endless query", async () => {
	const fetch = mcpServer();
	const params: Partial<SearchParams> = { fetch, recency: "week", query: "bash $$ vs $& site:bun.sh" };
	await runMcp(engine(), params);
	const { arguments: args } = fetch.calls.find(({ body }) => body?.method === "tools/call")!.body.params;
	expect(args).toEqual({ q: "bash $$ vs $&", count: 10, since: "week" });

	const long = mcpServer();
	expect((await failure(runMcp(engine(), { fetch: long, query: "x".repeat(70_000) }))).status).toBe(400);
	expect(long.calls).toEqual([]);
});
