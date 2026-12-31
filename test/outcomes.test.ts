/** Every provider against made-up servers: success, empty, error, timeout, cancel and missing credentials. */
import { describe, expect, it } from "bun:test";
import type { FetchImpl, SearchResponse } from "../src/search/types";
import {
	answering,
	type Call,
	failure,
	GATEWAY_KEY,
	gatewayReply,
	hanging,
	isOffered,
	isolate,
	load,
	MODELS,
	modelSearch,
	search,
	useGateway,
} from "./helpers";

isolate();

const URL_A = "https://example.com/a";
const KEY = "engine-key-fake";
const VIDEO = "dQw4w9WgXcQ";

interface Case {
	id: string;
	/** Runs a search with credentials in place. */
	run(
		fetch: FetchImpl,
		options?: { signal?: AbortSignal; timeoutMs?: number },
	): Promise<Omit<SearchResponse, "provider">>;
	setup?(): void;
	success(call: Call): Response;
	url: string;
	empty(call: Call): Response;
	/** Error status of an empty answer, for providers that report it as "no results". */
	emptyStatus?: number;
	/** The secret the request carries, if any. */
	secret?: string;
	/** Status the error carries for an upstream 401; default 401. */
	errorStatus?: number;
	/** How a timeout or cancel ends, when the provider answers with what it has. */
	withoutKey: "refused" | "not offered" | "works";
}

const markdown = (rows: string) =>
	`---\nengine: x\n---\n## Organic Results\n\n| Title | Snippet | Date |\n|---|---|---|\n${rows}`;

function vertical(id: string): Case {
	return {
		id,
		setup: useGateway,
		run: (fetch, options) => search(id, fetch, options),
		success: () => gatewayReply({ result: markdown(`| [Result A](${URL_A}) | About A | 2026-12-01 |\n`) }),
		url: URL_A,
		empty: () => gatewayReply({ result: markdown("") }),
		emptyStatus: 204,
		secret: GATEWAY_KEY,
		withoutKey: "not offered",
	};
}

const EDGAR_HIT = {
	_id: "0000320193-26-000001:a10k.htm",
	_source: {
		ciks: ["0000320193"],
		display_names: ["Apple Inc.  (AAPL)  (CIK 0000320193)"],
		adsh: "0000320193-26-000001",
		form: "10-K",
		file_date: "2026-11-01",
	},
};

const ENGINE_CASES: Case[] = [
	{
		id: "sec",
		run: (fetch, options) => search("sec", fetch, options),
		success: () => Response.json({ hits: { total: { value: 1 }, hits: [EDGAR_HIT] } }),
		url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/a10k.htm",
		empty: () => Response.json({ hits: { total: { value: 0 }, hits: [] } }),
		withoutKey: "works",
	},
	{
		id: "gdelt",
		run: (fetch, options) => search("gdelt", fetch, options),
		success: () => Response.json({ articles: [{ url: URL_A, title: "Result A", domain: "example.com" }] }),
		url: URL_A,
		empty: () => Response.json({}),
		withoutKey: "works",
	},
	{
		id: "papers",
		run: (fetch, options) =>
			search("papers", fetch, { ...options, keys: { openalex: KEY }, settings: { "papers.sources": "openalex" } }),
		success: () =>
			Response.json({
				results: [{ id: "https://openalex.org/W1", doi: "https://doi.org/10.1234/a", display_name: "A" }],
			}),
		url: "https://doi.org/10.1234/a",
		empty: () => Response.json({ results: [] }),
		secret: KEY,
		errorStatus: 503,
		withoutKey: "works",
	},
	{
		id: "serpapi",
		run: (fetch, options) => search("serpapi", fetch, { ...options, keys: { serpapi: KEY } }),
		success: () => Response.json({ organic_results: [{ title: "Result A", link: URL_A, snippet: "About A" }] }),
		url: URL_A,
		empty: () => Response.json({ error: "Google hasn't returned any results for this query." }),
		secret: KEY,
		withoutKey: "not offered",
	},
	vertical("serpapi-scholar"),
	vertical("serpapi-news"),
	vertical("serpapi-patents"),
	vertical("serpapi-forums"),
	{
		id: "serpapi-transcript",
		setup: useGateway,
		run: (fetch, options) => search("serpapi-transcript", fetch, { ...options, query: `https://youtu.be/${VIDEO}` }),
		success: call =>
			call.url.hostname === "www.youtube.com"
				? Response.json({ title: "Talk", author_name: "Channel" })
				: gatewayReply({ total: 1, lines: ["0:00 hello"], chapters: [] }),
		url: `https://www.youtube.com/watch?v=${VIDEO}`,
		empty: () => gatewayReply({ total: 0, lines: [] }),
		emptyStatus: 404,
		secret: GATEWAY_KEY,
		withoutKey: "not offered",
	},
	{
		id: "firecrawl-dev",
		run: (fetch, options) => search("firecrawl-dev", fetch, { ...options, keys: { firecrawl: KEY } }),
		success: () => Response.json({ success: true, results: [{ url: URL_A, title: "A", passages: [{ text: "p" }] }] }),
		url: URL_A,
		empty: () => Response.json({ success: true, results: [] }),
		secret: KEY,
		withoutKey: "works",
	},
];

const hits = [{ title: "Result A", url: URL_A, content: "About A", date: "2026-12-01" }];
const MODEL_REPLIES: Record<string, Pick<Case, "success" | "empty" | "emptyStatus">> = {
	mistral: {
		success: () =>
			Response.json({
				outputs: [{ type: "message.output", content: [{ type: "tool_reference", url: URL_A, title: "Result A" }] }],
			}),
		empty: () => Response.json({ outputs: [] }),
	},
	groq: {
		success: () =>
			Response.json({
				choices: [
					{
						message: {
							content: "Answer",
							executed_tools: [{ type: "browser_search", search_results: { results: hits } }],
						},
					},
				],
			}),
		empty: () => Response.json({ choices: [{ message: { content: "", executed_tools: [] } }] }),
	},
	moonshot: {
		success: () => Response.json({ search_results: hits }),
		empty: () => Response.json({ search_results: [] }),
		emptyStatus: 204,
	},
	minimax: {
		success: () => Response.json({ organic: [{ title: "Result A", link: URL_A }], base_resp: { status_code: 0 } }),
		empty: () => Response.json({ organic: [], base_resp: { status_code: 0 } }),
		emptyStatus: 204,
	},
	venice: { success: () => Response.json({ results: hits }), empty: () => Response.json({ results: [] }) },
	qianfan: { success: () => Response.json({ references: hits }), empty: () => Response.json({ references: [] }) },
};

const MODEL_CASES: Case[] = Object.keys(MODELS).map(id => ({
	id,
	run: (fetch, options) => modelSearch(id, fetch, options),
	...MODEL_REPLIES[id.replace(/-code(-cn)?$/, "")]!,
	url: URL_A,
	secret: "model-key-fake",
	withoutKey: "refused",
}));

const CASES = [...ENGINE_CASES, ...MODEL_CASES];

it("covers every registered provider", () => {
	const { engines, modelSearches, errors } = load();
	expect(errors).toEqual([]);
	expect([...engines.keys(), ...modelSearches.keys()].sort()).toEqual(CASES.map(({ id }) => id).sort());
});

for (const provider of CASES) {
	describe(provider.id, () => {
		it("returns the results", async () => {
			provider.setup?.();
			const fetch = answering(provider.success);
			const response = await provider.run(fetch);
			expect(response.sources.map(source => source.url)).toEqual([provider.url]);
			const [{ url, headers }] = fetch.calls as [Call];
			const sent = `${url} ${[...headers.values()].join(" ")}`;
			if (provider.secret) expect(sent).toContain(provider.secret);
			expect(JSON.stringify(response)).not.toContain(provider.secret ?? KEY);
		});

		it("reports an empty answer", async () => {
			provider.setup?.();
			const run = provider.run(answering(provider.empty));
			if (provider.emptyStatus) expect((await failure(run)).status).toBe(provider.emptyStatus);
			else expect((await run).sources).toEqual([]);
		});

		it("reports a server error without the key or an address", async () => {
			provider.setup?.();
			const echo = answering(call =>
				Response.json({ error: `bad key at ${call.url} ${call.headers.get("authorization")}` }, { status: 401 }),
			);
			const error = await failure(provider.run(echo));
			expect(error.status).toBe(provider.errorStatus ?? 401);
			expect(error.message).not.toMatch(/https?:|-fake/);
		});

		it("reports a failed connection without the key or an address", async () => {
			provider.setup?.();
			const refused = answering(call => {
				throw new Error(`Unable to connect to ${call.url} with ${call.headers.get("authorization")}`);
			});
			const error = await failure(provider.run(refused));
			expect(error.message).not.toMatch(/https?:|-fake/);
		});

		it("ends at the timeout", async () => {
			provider.setup?.();
			expect((await failure(provider.run(hanging, { timeoutMs: 30 }))).name).toBe("TimeoutError");
		});

		it("ends when cancelled", async () => {
			provider.setup?.();
			const controller = new AbortController();
			const run = failure(provider.run(hanging, { signal: controller.signal }));
			setTimeout(() => controller.abort(), 10);
			expect((await run).name).toBe("AbortError");
		});

		it(`without credentials: ${provider.withoutKey}`, async () => {
			const fetch = answering(provider.success);
			if (provider.withoutKey === "refused") {
				await failure(modelSearch(provider.id, fetch, { key: null }));
				expect(fetch.calls).toEqual([]);
				return;
			}
			expect(await isOffered(provider.id)).toBe(provider.withoutKey === "works");
			if (provider.withoutKey === "not offered") {
				await failure(search(provider.id, fetch, provider.id === "serpapi-transcript" ? { query: VIDEO } : {}));
				expect(fetch.calls.filter(call => call.url.hostname !== "www.youtube.com")).toEqual([]);
				return;
			}
			const settings = { "papers.sources": "openalex" };
			expect((await search(provider.id, fetch, { settings })).sources).toHaveLength(1);
		});
	});
}
