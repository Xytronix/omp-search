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
	headers: Headers;
	body: string;
}

const gatewayText = (text: string) => Response.json({ result: { content: [{ type: "text", text }] } });
const gatewayValue = (value: unknown) =>
	gatewayText(`Execution completed successfully.\nReturn value: ${JSON.stringify(value)}\n`);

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
	"api.crossref.org": () => Response.json({ message: { items: [{ DOI: "10.1234/found", title: ["Found page"] }] } }),
	"api.firecrawl.dev": () => Response.json({ success: true, results: [{ url: PAGE, title: "Found page" }] }),
	"serpapi.com": () => Response.json({ organic_results: [{ title: "Found page", link: PAGE }] }),
	"gateway.test": ({ body }) => {
		if (body.includes("readToolFile")) return gatewayText("def find(q: str) -> dict: ...");
		if (body.includes("Docs.find")) return gatewayValue([{ title: "Found page", url: PAGE }]);
		if (body.includes("youtube_video_transcript")) return gatewayValue({ total: 1, lines: ["0:01 Found page"] });
		return gatewayValue(`## Results\n\n| Title |\n|---|\n| [Found page](${PAGE}) |\n`);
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
			const { pathname } = new URL(request.url);
			const [, host = "", ...rest] = pathname.split("/");
			const entry = { host, path: `/${rest.join("/")}`, headers: request.headers, body: await request.text() };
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
const CREDENTIALS = {
	...Object.fromEntries(KEYS.map(name => [name, "e2e-key-fake"])),
	BIFROST_MCP_ENDPOINT: "https://gateway.test/mcp",
	BIFROST_MCP_API_KEY: "e2e-key-fake",
};

async function omp(host: string, args: string[], env: Record<string, string> = {}) {
	const agentDir = path.join(home, ".omp/agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		JSON.stringify({
			extensions: [extension],
			papers: { sources: "crossref" },
			providers: { gatewaySearch: { "team-docs": { server: "Docs", tool: "find", args: { q: "{query}" } } } },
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
		["web/firecrawl-dev", "api.firecrawl.dev"],
		["web/serpapi", "serpapi.com"],
		["web/serpapi-scholar", "gateway.test"],
		["web/serpapi-news", "gateway.test"],
		["web/serpapi-patents", "gateway.test"],
		["web/serpapi-forums", "gateway.test"],
		["web/team-docs", "gateway.test"],
		["mistral/mistral-large-latest", "api.mistral.ai"],
		["groq/openai/gpt-oss-120b", "api.groq.com"],
		["moonshot/kimi-k3", "api.moonshot.ai"],
		["minimax-code/MiniMax-M4", "api.minimax.io"],
		["venice/venice-uncensored", "api.venice.ai"],
		["qianfan/deepseek-v3.2", "qianfan.baidubce.com"],
	])(
		"%s searches %s and nothing else",
		async (model, host) => {
			const { code, output } = await omp(withHook!, ["q", "--model", model, "lithium"], CREDENTIALS);
			expect(output).toMatch(/Found (page|Corp)/);
			expect(code).toBe(0);
			expect(hosts()).toEqual([host]);
		},
		TIMEOUT,
	);

	it(
		"web/serpapi-transcript reads a video's transcript",
		async () => {
			const { output } = await omp(
				withHook!,
				["q", "--model", "web/serpapi-transcript", "dQw4w9WgXcQ"],
				CREDENTIALS,
			);
			expect(output).toContain("0:01 Found page");
		},
		TIMEOUT,
	);

	it(
		"does not replace a chosen provider that fails, and logs no key, query or address",
		async () => {
			failing = true;
			try {
				const { code, output } = await omp(withHook!, ["q", "--model", "web/serpapi", "secret-query"], CREDENTIALS);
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

	it(
		"does not run a provider without its key",
		async () => {
			const { code } = await omp(withHook!, ["q", "--model", "web/serpapi", "lithium"]);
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
