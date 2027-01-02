/**
 * Runs the real omp with this extension and a fake network. The installed omp
 * package has no `registerSearchProvider`, so a scripted model calls the tool
 * the extension adds there; `OMP_STOCK` names another such omp to run instead.
 * `OMP_WITH_HOOK` names the `packages/coding-agent` folder of a checkout that
 * has the API, and without that variable its searches are skipped.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const extension = path.join(import.meta.dir, "../..");
const PAGE = "https://example.com/found-page";

interface Received {
	host: string;
	path: string;
	params: URLSearchParams;
	headers: Headers;
	body: string;
}

const KEY = "e2e-key-fake";

/** SerpApi's reply by engine; any other engine is refused. */
const SERPAPI_REPLIES: Record<string, unknown> = {
	google_light: { organic_results: [{ title: "Found page", link: PAGE }] },
	google_scholar: { organic_results: [{ title: "Found page", link: PAGE }] },
	google_news: { news_results: [{ title: "Found page", link: PAGE }] },
	google_patents: { organic_results: [{ title: "Found page", patent_link: PAGE }] },
	google_forums: { organic_results: [{ title: "Found page", link: PAGE }] },
	youtube_video_transcript: { transcript: [{ snippet: "Found page", start_time_text: "0:01" }] },
	google_jobs: { jobs_results: [{ title: "Found page", share_link: PAGE }] },
};

const hits = [{ title: "Found page", url: PAGE, content: "Text", date: "2026-12-01" }];
/** What each outside host answers. */
const REPLIES: Record<string, (request: Received) => Response> = {
	"efts.sec.gov": () =>
		Response.json({
			hits: {
				hits: [
					{
						_id: "1-26-1:doc.htm",
						_source: { ciks: ["0000000042"], adsh: "1-26-1", form: "10-K", display_names: ["Found Corp"] },
					},
				],
			},
		}),
	"api.gdeltproject.org": () => Response.json({ articles: [{ url: PAGE, title: "Found page" }] }),
	"api.openalex.org": () => Response.json({ results: [{ doi: "10.1234/found", display_name: "Found page" }] }),
	"api.semanticscholar.org": () =>
		Response.json({ data: [{ title: "Found page", externalIds: { DOI: "10.1234/found" } }] }),
	"www.ebi.ac.uk": () => Response.json({ resultList: { result: [{ doi: "10.1234/found", title: "Found page" }] } }),
	"api.crossref.org": () => Response.json({ message: { items: [{ DOI: "10.1234/found", title: ["Found page"] }] } }),
	"api.core.ac.uk": () => Response.json({ results: [{ doi: "10.1234/found", title: "Found page" }] }),
	"api.firecrawl.dev": () => Response.json({ success: true, results: [{ url: PAGE, title: "Found page" }] }),
	"context7.com": ({ path, params, headers }) => {
		if (headers.get("authorization") !== `Bearer ${KEY}`) {
			return Response.json({ error: "invalid_api_key", message: "Invalid API key" }, { status: 401 });
		}
		if (path === "/api/v2/libs/search" && params.get("libraryName") === "found") {
			return Response.json({ results: [{ id: "/found/docs", title: "Found" }], searchFilterApplied: false });
		}
		if (path === "/api/v2/context" && params.get("libraryId")?.startsWith("/found/docs")) {
			return Response.json({
				libraryId: params.get("libraryId"),
				codeSnippets: [],
				infoSnippets: [{ pageId: PAGE, breadcrumb: "Found page", content: "Documented text", contentTokens: 2, rank: 1 }],
			});
		}
		return Response.json({ error: "library_not_found", message: "Library not found" }, { status: 404 });
	},
	"serpapi.com": ({ params }) => {
		if (params.get("api_key") !== KEY) return Response.json({ error: "Invalid API key" }, { status: 401 });
		const reply = SERPAPI_REPLIES[params.get("engine") ?? ""];
		return reply ? Response.json(reply) : Response.json({ error: "Unsupported engine" }, { status: 400 });
	},
	"docs.test": ({ body }) => {
		const { id, method, params } = JSON.parse(body);
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({
			protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" },
		});
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		if (method === "tools/list") return reply({ tools: [{ name: "find", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] });
		if (method === "tools/call" && params.name === "find" && params.arguments.q === "lithium") {
			return reply({ content: [], structuredContent: { items: hits } });
		}
		return new Response(null, { status: 400 });
	},
	"www.youtube.com": () => Response.json({ title: "Found page" }),
	"api.mistral.ai": () =>
		Response.json({
			outputs: [{ type: "message.output", content: [{ type: "tool_reference", url: PAGE, title: "Found page" }] }],
		}),
	"api.groq.com": () =>
		Response.json({ choices: [{ message: { executed_tools: [{ search_results: { results: hits } }] } }] }),
	"api.moonshot.ai": () => Response.json({ search_results: hits }),
	"api.minimax.io": () => Response.json({ organic: [{ title: "Found page", link: PAGE }] }),
	"api.venice.ai": () => Response.json({ results: hits }),
	"qianfan.baidubce.com": () => Response.json({ references: hits }),
};

/** Host of the scripted chat model that drives the agent. */
const MODEL_HOST = "model.test";

interface ChatRequest {
	messages: { role: string; content: unknown }[];
	tools?: { function: { name: string } }[];
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map(part => part.text ?? "").join("") : "";
}

/** Makes the tool call a prompt `call <tool> <JSON arguments>` asks for, then repeats the tool's answer. */
function modelReply(body: string): Response {
	const { messages, tools = [] } = JSON.parse(body) as ChatRequest;
	const answer = messages.findLast(({ role }) => role === "tool");
	const prompts = messages.filter(({ role }) => role === "user").map(({ content }) => messageText(content));
	const [, tool, args] = /\bcall (\w+) (\{.*\})/.exec(prompts.join("\n")) ?? [];
	let delta: object = {
		role: "assistant",
		content: answer ? `tool said: ${messageText(answer.content)}` : "nothing to call",
	};
	if (!answer && tool && args) {
		// omp offers some tools only as commands of its bash tool.
		const direct = tools.some(offered => offered.function.name === tool);
		const call = direct
			? { name: tool, arguments: args }
			: { name: "bash", arguments: JSON.stringify({ command: `${tool} -j '${args}'` }) };
		delta = { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] };
	}
	const base = { id: "chat", object: "chat.completion.chunk", created: 0, model: "scripted" };
	const chunks = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] },
		{ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
	];
	return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

interface Run {
	received: Received[];
	/** Every search service answers with an error. */
	failing: boolean;
}

/** Runs by the first path segment of their requests, so that none sees another's. */
const runs = new Map<string, Run>();
let server: ReturnType<typeof Bun.serve>;
let root = "";

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-search-e2e-"));
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const { pathname, searchParams: params } = new URL(request.url);
			const [, id = "", host = "", ...rest] = pathname.split("/");
			const run = runs.get(id);
			if (!run) return new Response("unknown run", { status: 404 });
			const body = await request.text();
			if (host === MODEL_HOST) {
				// omp keeps the connection to its chat model warm with HEAD requests.
				return request.method === "POST" ? modelReply(body) : new Response(null, { status: 405 });
			}
			// omp may refresh a provider's model list at startup; it keeps its bundled list without an answer.
			if (pathname.endsWith("/models")) return new Response("not faked", { status: 404 });
			const entry = { host, path: `/${rest.join("/")}`, params, headers: request.headers, body };
			run.received.push(entry);
			if (run.failing) return Response.json({ error: "upstream is down" }, { status: 500 });
			return REPLIES[host]?.(entry) ?? new Response("not faked", { status: 404 });
		},
	});
});

afterAll(async () => {
	await server.stop(true);
	fs.rmSync(root, { recursive: true, force: true });
});

const KEYS = [
	"CONTEXT7_API_KEY",
	"SERPAPI_API_KEY",
	"MISTRAL_API_KEY",
	"GROQ_API_KEY",
	"MOONSHOT_API_KEY",
	"MINIMAX_CODE_API_KEY",
	"VENICE_API_KEY",
	"QIANFAN_API_KEY",
];
const CREDENTIALS = Object.fromEntries(KEYS.map(name => [name, KEY]));
const SERPAPI_ONLY = { SERPAPI_API_KEY: KEY };

interface RunOptions {
	/** The model of the `web` role. */
	web?: string;
	/** More settings under `providers`. */
	providers?: object;
	failing?: boolean;
}

async function omp(host: string, args: string[], env: Record<string, string> = {}, options: RunOptions = {}) {
	const home = fs.mkdtempSync(path.join(root, "run-"));
	const id = path.basename(home);
	const received: Received[] = [];
	runs.set(id, { received, failing: options.failing ?? false });
	const network = `${server.url.origin}/${id}`;
	const agentDir = path.join(home, ".omp/agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			extensions: [extension],
			papers: { sources: "crossref" },
			...(options.web && { modelRoles: { web: options.web } }),
			providers: {
				...options.providers,
				mcpSearch: { "direct-docs": { url: "https://docs.test/mcp", tool: "find", args: { q: "{query}" }, results: { path: "items" } } },
			},
		}),
	);
	fs.writeFileSync(
		path.join(agentDir, "models.yml"),
		JSON.stringify({
			providers: {
				scripted: {
					baseUrl: `${network}/${MODEL_HOST}/v1`,
					auth: "none",
					api: "openai-completions",
					models: [{ id: "scripted", name: "Scripted", reasoning: false }],
				},
			},
		}),
	);
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			path.join(import.meta.dir, "fake-network.ts"),
			path.join(host, "src/cli.ts"),
			...args,
		],
		{
			cwd: home,
			env: {
				PATH: process.env.PATH!,
				HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
				FAKE_NETWORK_URL: network,
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	const code = await child.exited;
	const logs = fs.readdirSync(home, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".log"));
	return {
		code,
		output: Bun.stripANSI(`${stdout}\n${stderr}`),
		logs: logs.map(file => fs.readFileSync(path.join(home, file), "utf8")).join("\n"),
		received,
		/** The search services that were asked; omp's own startup requests go elsewhere. */
		hosts: [...new Set(received.map(({ host }) => host))].filter(host => host in REPLIES),
	};
}

const TIMEOUT = 60_000;

const withHook = process.env.OMP_WITH_HOOK;
describe.skipIf(!withHook)("omp with the hook", () => {
	it.each([
		["web/sec", "efts.sec.gov"],
		["web/gdelt", "api.gdeltproject.org"],
		["web/papers", "api.crossref.org"],
		["web/openalex", "api.openalex.org"],
		["web/semantic", "api.semanticscholar.org"],
		["web/europepmc", "www.ebi.ac.uk"],
		["web/crossref", "api.crossref.org"],
		["web/scholar", "serpapi.com"],
		["web/core", "api.core.ac.uk"],
		["web/firecrawl-dev", "api.firecrawl.dev"],
		["web/serpapi", "serpapi.com"],
		["web/serpapi-scholar", "serpapi.com"],
		["web/serpapi-news", "serpapi.com"],
		["web/serpapi-patents", "serpapi.com"],
		["web/serpapi-forums", "serpapi.com"],
		["web/direct-docs", "docs.test"],
		["mistral/mistral-large-latest", "api.mistral.ai"],
		["groq/openai/gpt-oss-120b", "api.groq.com"],
		["moonshot/kimi-k3", "api.moonshot.ai"],
		["minimax-code/MiniMax-M4", "api.minimax.io"],
		["venice/venice-uncensored", "api.venice.ai"],
		["qianfan/deepseek-v3.2", "qianfan.baidubce.com"],
	])(
		"%s searches %s and nothing else",
		async (model, host) => {
			const credentials = host === "serpapi.com" ? SERPAPI_ONLY : CREDENTIALS;
			const { code, output, hosts } = await omp(withHook!, ["q", "--model", model, "lithium"], credentials);
			expect(output).toMatch(/Found (page|Corp)/);
			expect(code).toBe(0);
			expect(hosts).toEqual([host]);
		},
		TIMEOUT,
	);

	it(
		"web/serpapi-transcript reads a video's transcript",
		async () => {
			const { code, output, hosts } = await omp(
				withHook!,
				["q", "--model", "web/serpapi-transcript", "dQw4w9WgXcQ"],
				SERPAPI_ONLY,
			);
			expect(output).toContain("0:01 Found page");
			expect(code).toBe(0);
			expect(hosts.sort()).toEqual(["serpapi.com", "www.youtube.com"]);
		},
		TIMEOUT,
	);

	it.each([
		["/found/docs/v1.2.0 how to start", "/found/docs/v1.2.0", ["/api/v2/context"]],
		["found how to start", "/found/docs", ["/api/v2/libs/search", "/api/v2/context"]],
	])(
		"web/context7 reads the documentation for %p",
		async (query, library, paths) => {
			const args = ["q", "--model", "web/context7", query];
			const { code, output, hosts, received } = await omp(withHook!, args, { CONTEXT7_API_KEY: KEY });
			expect(output).toContain(`Library: ${library}`);
			expect(output).toContain("Documented text");
			expect(code).toBe(0);
			expect(hosts).toEqual(["context7.com"]);
			expect(received.map(({ path }) => path)).toEqual(paths);
		},
		TIMEOUT,
	);

	it.each(["web/serpapi", "web/serpapi-scholar"])(
		"does not replace a chosen %s that fails, and logs no key, query or address",
		async model => {
			const args = ["q", "--model", model, "secret-query"];
			const { code, output, hosts, logs } = await omp(withHook!, args, CREDENTIALS, { failing: true });
			expect(code).toBe(1);
			expect(output).toContain("SerpApi error (500)");
			expect(hosts).toEqual(["serpapi.com"]);
			expect(output).not.toContain("e2e-key-fake");
			expect(logs).not.toMatch(/e2e-key-fake|secret-query|serpapi\.com/);
		},
		TIMEOUT,
	);

	it.each(["web/serpapi", "web/serpapi-news", "web/scholar"])(
		"does not run %s without its key",
		async model => {
			const { code, received } = await omp(withHook!, ["q", "--model", model, "lithium"]);
			expect(code).not.toBe(0);
			expect(received).toEqual([]);
		},
		TIMEOUT,
	);
});

const stock = process.env.OMP_STOCK ?? path.join(extension, "node_modules/@oh-my-pi/pi-coding-agent");
describe("omp without the hook", () => {
	const call = (tool: string, args: object, env?: Record<string, string>, options?: RunOptions) => {
		const prompt = `call ${tool} ${JSON.stringify(args)}`;
		const flags = ["--model", "scripted/scripted", "--no-session", "--no-title", "--auto-approve"];
		return omp(stock, ["-p", ...flags, prompt], env, options);
	};

	it.each([
		["sec", "efts.sec.gov", {}],
		["papers", "api.crossref.org", {}],
		["openalex", "api.openalex.org", {}],
		["direct-docs", "docs.test", {}],
		["serpapi", "serpapi.com", SERPAPI_ONLY],
		["serpapi-news", "serpapi.com", SERPAPI_ONLY],
	])(
		"omp_search asks %s at %s and nothing else",
		async (provider, host, env) => {
			const { output, hosts } = await call("omp_search", { provider, query: "lithium" }, env);
			expect(output).toMatch(/tool said: [^]*Found (page|Corp)/);
			expect(hosts).toEqual([host]);
		},
		TIMEOUT,
	);

	it(
		"omp_search reads library documentation from Context7",
		async () => {
			const args = { provider: "context7", query: "found how to start" };
			const { output, hosts } = await call("omp_search", args, { CONTEXT7_API_KEY: KEY });
			expect(output).toContain("Documented text");
			expect(hosts).toEqual(["context7.com"]);
		},
		TIMEOUT,
	);

	it(
		"omp_search names a missing key and asks nobody",
		async () => {
			const { output, hosts } = await call("omp_search", { provider: "serpapi", query: "lithium" });
			expect(output).toContain("SERPAPI_API_KEY");
			expect(hosts).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"omp_search asks no keyless service with providers.webKeyless off",
		async () => {
			const { output, hosts } = await call("omp_search", { provider: "sec", query: "lithium" }, {}, { providers: { webKeyless: false } });
			expect(output).toContain("providers.webKeyless is off");
			expect(hosts).toEqual([]);
		},
		TIMEOUT,
	);

	it(
		"omp_search shows a failure without the key and asks nobody else",
		async () => {
			const args = { provider: "serpapi", query: "lithium" };
			const { output, hosts, logs } = await call("omp_search", args, SERPAPI_ONLY, { failing: true });
			expect(output).toContain("SerpApi error (500)");
			expect(hosts).toEqual(["serpapi.com"]);
			expect(output).not.toContain(KEY);
			expect(logs).not.toContain(KEY);
		},
		TIMEOUT,
	);

	it.each([
		["mistral/mistral-large-latest", "api.mistral.ai", "MISTRAL_API_KEY"],
		["groq/openai/gpt-oss-120b", "api.groq.com", "GROQ_API_KEY"],
		["moonshot/kimi-k3", "api.moonshot.ai", "MOONSHOT_API_KEY"],
		["minimax-code/MiniMax-M4", "api.minimax.io", "MINIMAX_CODE_API_KEY"],
		["venice/venice-uncensored", "api.venice.ai", "VENICE_API_KEY"],
		["qianfan/deepseek-v3.2", "qianfan.baidubce.com", "QIANFAN_API_KEY"],
	])(
		"web_search runs on %s",
		async (web, host, variable) => {
			const { output, hosts } = await call("web_search", { query: "lithium" }, { [variable]: KEY }, { web });
			expect(output).toContain("Found page");
			expect(hosts).toEqual([host]);
		},
		TIMEOUT,
	);
});

describe.each([
	["without the hook", stock],
	["with the hook", withHook],
])("omp_lookup on omp %s", (_name, host) => {
	const lookup = (args: object, env: Record<string, string>, options: RunOptions = {}) => {
		const flags = ["--model", "scripted/scripted", "--no-session", "--no-title", "--auto-approve"];
		return omp(host!, ["-p", ...flags, `call omp_lookup ${JSON.stringify(args)}`], env, {
			...options,
			providers: { structuredLookup: true },
		});
	};

	it.skipIf(!host)(
		"asks the named provider and nobody else",
		async () => {
			const { output, hosts } = await lookup({ provider: "serpapi", kind: "jobs", query: "welder" }, SERPAPI_ONLY);
			expect(output).toMatch(/tool said: [^]*Found page/);
			expect(hosts).toEqual(["serpapi.com"]);
		},
		TIMEOUT,
	);

	it.skipIf(!host)(
		"shows a failure without the key and asks nobody else",
		async () => {
			const args = { provider: "serpapi", kind: "jobs", query: "welder" };
			const { output, hosts, logs } = await lookup(args, SERPAPI_ONLY, { failing: true });
			expect(output).toContain("SerpApi error (500)");
			expect(hosts).toEqual(["serpapi.com"]);
			expect(output).not.toContain(KEY);
			expect(logs).not.toContain(KEY);
		},
		TIMEOUT,
	);
});
