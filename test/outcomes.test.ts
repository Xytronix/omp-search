/** Every provider against made-up servers: success, empty, error, timeout, cancel and missing credentials. */
import { describe, expect, it } from "bun:test";
import { TREG_SEARCH_IDS } from "../src/providers/treg";
import type { FetchImpl, SearchResponse } from "../src/search/types";
import {
	answering,
	type Call,
	failure,
	hanging,
	isOffered,
	isolate,
	load,
	MODELS,
	modelSearch,
	search,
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
	success(call: Call): Response;
	url: string;
	empty(call: Call): Response;
	/** Error status of an empty answer, for providers that report it as "no results". */
	emptyStatus?: number;
	/** The secret the request carries, if any. */
	secret?: string;
	/** Status the error carries for an upstream 401; default 401. */
	errorStatus?: number;
	withoutKey: "refused" | "not offered" | "works";
}

function vertical(id: string, list = "organic_results", link = "link"): Case {
	return {
		id,
		run: (fetch, options) => search(id, fetch, { ...options, keys: { serpapi: KEY } }),
		success: () => Response.json({ [list]: [{ title: "Result A", [link]: URL_A, snippet: "About A" }] }),
		url: URL_A,
		empty: () => Response.json({ error: "Google hasn't returned any results for this query." }),
		emptyStatus: 204,
		secret: KEY,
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
		id: "context7",
		run: (fetch, options) =>
			search("context7", fetch, { ...options, keys: { context7: KEY }, query: "/owner/repo how to start" }),
		success: () => Response.json({ codeSnippets: [], infoSnippets: [{ pageId: URL_A, content: "text", rank: 1 }] }),
		empty: () => Response.json({ codeSnippets: [], infoSnippets: [] }),
		emptyStatus: 204,
		url: URL_A,
		secret: KEY,
		withoutKey: "not offered",
	},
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
	...(["openalex", "semantic", "europepmc", "crossref", "scholar", "core"] as const).map((id): Case => {
		const credentials = { openalex: "openalex", semantic: "semantic-scholar", europepmc: "", crossref: "", scholar: "serpapi", core: "core" };
		const key = credentials[id];
		const doi = "10.1234/one";
		const row = { title: "Standalone paper", doi };
		const reply = (empty: boolean) => {
			const list = <T>(item: T) => empty ? [] : [item, item];
			switch (id) {
				case "openalex": return Response.json({ results: list({ display_name: row.title, doi }) });
				case "semantic": return Response.json({ data: list({ title: row.title, externalIds: { DOI: doi } }) });
				case "europepmc": return Response.json({ resultList: { result: list(row) } });
				case "crossref": return Response.json({ message: { items: list({ DOI: doi, title: [row.title] }) } });
				case "scholar": return Response.json({ organic_results: list({ title: row.title, link: `https://doi.org/${doi}` }) });
				case "core": return Response.json({ results: list(row) });
			}
		};
		return {
			id,
			run: (fetch, options) => search(id, fetch, {
				...options, keys: key ? { [key]: KEY } : {}, settings: { "papers.sources": "invalid-for-aggregate" },
			}),
			success: () => reply(false),
			empty: () => reply(true),
			url: `https://doi.org/${doi}`,
			secret: key ? KEY : undefined,
			errorStatus: 503,
			withoutKey: id === "scholar" ? "not offered" : "works",
		};
	}),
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
	vertical("serpapi-news", "news_results"),
	vertical("serpapi-patents", "organic_results", "patent_link"),
	vertical("serpapi-forums"),
	{
		id: "serpapi-transcript",
		run: (fetch, options) =>
			search("serpapi-transcript", fetch, {
				...options,
				keys: { serpapi: KEY },
				query: `https://youtu.be/${VIDEO}`,
			}),
		success: call =>
			call.url.hostname === "www.youtube.com"
				? Response.json({ title: "Talk", author_name: "Channel" })
				: Response.json({ transcript: [{ snippet: "hello", start_time_text: "0:00" }] }),
		url: `https://www.youtube.com/watch?v=${VIDEO}`,
		empty: () => Response.json({ transcript: [] }),
		emptyStatus: 404,
		secret: KEY,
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

const academic = {
	arxiv: { host: "export.arxiv.org" }, openreview: { host: "api2.openreview.net", credential: "openreview" },
	dblp: { host: "api.dblp.org" }, pubmed: { host: "eutils.ncbi.nlm.nih.gov" }, pmc: { host: "eutils.ncbi.nlm.nih.gov" },
	biorxiv: { host: "www.ebi.ac.uk" }, medrxiv: { host: "www.ebi.ac.uk" },
	zenodo: { host: "zenodo.org" }, openaire: { host: "api.openaire.eu" }, doaj: { host: "doaj.org" },
	hal: { host: "api.archives-ouvertes.fr" }, ssrn: { host: "api.crossref.org" }, ieee: { host: "api.crossref.org" },
	acm: { host: "api.crossref.org" }, base: { host: "api.base-search.net", credential: "base" },
	citeseerx: { host: "api.openalex.org" }, iacr: { host: "api.openalex.org" },
};

for (const [id, source] of Object.entries(academic)) {
	it(`${id} routes the aggregate and explicit searches to the same index and guards upstream failures`, async () => {
		if (id === "base") process.env.BASE_NONCOMMERCIAL = "1";
		const keys = "credential" in source ? { [source.credential]: KEY } : {};
		for (const provider of [id, "papers"]) {
			const fetch = answering(({ url, headers }) => Response.json({
				error: `denied ${url} ${headers.get("authorization") ?? ""}`,
			}, { status: 403 }));
			const error = await failure(search(provider, fetch, { keys, settings: { "papers.sources": provider === id ? "core" : id } }));
			expect(error.message).not.toContain(KEY);
			expect(fetch.calls.map(call => call.url.hostname)).toEqual([source.host]);
		}
	}, 10_000);
}

const CASES = [...ENGINE_CASES, ...MODEL_CASES];

it("covers every registered provider", () => {
	const { engines, modelSearches, errors } = load();
	expect(errors).toEqual([]);
	// Treg's searches ask its catalog first; `treg.test.ts` covers them.
	const covered = [...CASES.map(({ id }) => id), ...Object.keys(academic), ...TREG_SEARCH_IDS];
	expect([...engines.keys(), ...modelSearches.keys()].sort()).toEqual(covered.sort());
});

it("keeps the other providers when omp refuses one", () => {
	const { engines, errors } = load(["gdelt"]);
	expect(engines.has("gdelt")).toBe(false);
	expect(engines.has("papers")).toBe(true);
	expect(errors).toHaveLength(1);
});

for (const provider of CASES) {
	describe(provider.id, () => {
		it("returns the results", async () => {
			const fetch = answering(provider.success);
			const response = await provider.run(fetch);
			expect(response.sources.map(source => source.url)).toEqual([provider.url]);
			const [{ url, headers }] = fetch.calls as [Call];
			const sent = `${url} ${[...headers.values()].join(" ")}`;
			if (provider.secret) expect(sent).toContain(provider.secret);
			expect(JSON.stringify(response)).not.toContain(provider.secret ?? KEY);
		});

		it("reports an empty answer", async () => {
			const run = provider.run(answering(provider.empty));
			if (provider.emptyStatus) expect((await failure(run)).status).toBe(provider.emptyStatus);
			else expect((await run).sources).toEqual([]);
		});

		it("reports a server error without the key or an address", async () => {
			const echo = answering(call =>
				Response.json({ error: `bad key at ${call.url} ${call.headers.get("authorization")}` }, { status: 401 }),
			);
			const error = await failure(provider.run(echo));
			expect(error.status).toBe(provider.errorStatus ?? 401);
			expect(error.message).not.toMatch(/https?:|-fake/);
		});

		it("reports a failed connection without the key or an address", async () => {
			const refused = answering(call => {
				throw new Error(`Unable to connect to ${call.url} with ${call.headers.get("authorization")}`);
			});
			const error = await failure(provider.run(refused));
			expect(error.message).not.toMatch(/https?:|-fake/);
		});

		it("ends at the timeout", async () => {
			expect((await failure(provider.run(hanging, { timeoutMs: 30 }))).name).toBe("TimeoutError");
		});

		it("ends when cancelled", async () => {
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
				expect(fetch.calls).toEqual([]);
				return;
			}
			const settings = { "papers.sources": "openalex" };
			expect((await search(provider.id, fetch, { settings })).sources).toHaveLength(1);
		});
	});
}
