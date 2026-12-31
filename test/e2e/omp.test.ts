/**
 * Runs the real omp with this extension and a fake network. The installed omp
 * 19.9.0 package has no `registerSearchProvider`; `OMP_WITH_HOOK` names the
 * `packages/coding-agent` folder of a checkout that has it, and without that
 * variable the searches are skipped.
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

const received: Received[] = [];
let failing = false;
let server: ReturnType<typeof Bun.serve>;
let home = "";

beforeAll(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), "omp-search-e2e-"));
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const { pathname, searchParams: params } = new URL(request.url);
			const [, host = "", ...rest] = pathname.split("/");
			const body = await request.text();
			const entry = { host, path: `/${rest.join("/")}`, params, headers: request.headers, body };
			received.push(entry);
			if (failing) return Response.json({ error: "upstream is down" }, { status: 500 });
			return REPLIES[host]?.(entry) ?? new Response("not faked", { status: 404 });
		},
	});
});

afterAll(async () => {
	await server.stop(true);
	fs.rmSync(home, { recursive: true, force: true });
});

const KEYS = [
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

async function omp(host: string, args: string[], env: Record<string, string> = {}) {
	const agentDir = path.join(home, ".omp/agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			extensions: [extension],
			papers: { sources: "crossref" },
			providers: {
				mcpSearch: { "direct-docs": { url: "https://docs.test/mcp", tool: "find", args: { q: "{query}" }, results: { path: "items" } } },
			},
		}),
	);
	received.length = 0;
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
				FAKE_NETWORK_URL: server.url.origin,
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code: await child.exited, output: Bun.stripANSI(`${stdout}\n${stderr}`) };
}

function logs(): string {
	const files = fs.readdirSync(home, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".log"));
	return files.map(file => fs.readFileSync(path.join(home, file), "utf8")).join("\n");
}

const hosts = () => [...new Set(received.map(({ host }) => host))];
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
			const { code, output } = await omp(withHook!, ["q", "--model", model, "lithium"], credentials);
			expect(output).toMatch(/Found (page|Corp)/);
			expect(code).toBe(0);
			expect(hosts()).toEqual([host]);
		},
		TIMEOUT,
	);

	it(
		"web/serpapi-transcript reads a video's transcript",
		async () => {
			const { code, output } = await omp(
				withHook!,
				["q", "--model", "web/serpapi-transcript", "dQw4w9WgXcQ"],
				SERPAPI_ONLY,
			);
			expect(output).toContain("0:01 Found page");
			expect(code).toBe(0);
			expect(hosts().sort()).toEqual(["serpapi.com", "www.youtube.com"]);
		},
		TIMEOUT,
	);

	it.each(["web/serpapi", "web/serpapi-scholar"])(
		"does not replace a chosen %s that fails, and logs no key, query or address",
		async model => {
			failing = true;
			try {
				const { code, output } = await omp(withHook!, ["q", "--model", model, "secret-query"], CREDENTIALS);
				expect(code).toBe(1);
				expect(output).toContain("SerpApi error (500)");
				expect(hosts()).toEqual(["serpapi.com"]);
				expect(output).not.toContain("e2e-key-fake");
				expect(logs()).not.toMatch(/e2e-key-fake|secret-query|serpapi\.com/);
			} finally {
				failing = false;
			}
		},
		TIMEOUT,
	);

	it.each(["web/serpapi", "web/serpapi-news", "web/scholar"])(
		"does not run %s without its key",
		async model => {
			const { code } = await omp(withHook!, ["q", "--model", model, "lithium"]);
			expect(code).not.toBe(0);
			expect(received).toEqual([]);
		},
		TIMEOUT,
	);
});

it(
	"an omp without the hook starts, adds nothing and says once what the extension needs",
	async () => {
		const withoutHook = path.join(extension, "node_modules/@oh-my-pi/pi-coding-agent");
		const { output } = await omp(withoutHook, ["-p", "--model", "mistral/mistral-large-latest", "hi"], CREDENTIALS);
		expect(output).not.toMatch(/web-search.*rejects|omp-search.*(?:failed|error)/i);
		expect(logs().match(/omp-search needs an omp/g)).toHaveLength(1);
	},
	TIMEOUT,
);
