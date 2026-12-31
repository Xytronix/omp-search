/** What each provider sends for a query with directives, dates and limits, and which key goes where. */
import { describe, expect, it } from "bun:test";
import { answering, failure, isKeyless, isolate, modelSearch, search } from "./helpers";

const { writeConfig } = isolate();

const reply = (body: unknown) => answering(() => Response.json(body));

describe("sec", () => {
	it("sends terms, exclusions and an inclusive date window", async () => {
		const fetch = reply({ hits: { hits: [] } });
		await search("sec", fetch, { query: '"going concern" Lithium -coal after:2025-01-01 before:2026-01-01' });
		expect(Object.fromEntries(fetch.calls[0]!.url.searchParams)).toEqual({
			q: '"going concern" lithium -coal',
			dateRange: "custom",
			startdt: "2025-01-01",
			enddt: "2025-12-31",
		});
	});

	it("limits the search to a filer named by site:", async () => {
		const fetch = reply({ hits: { hits: [] } });
		await search("sec", fetch, { query: "revenue site:sec.gov/Archives/edgar/data/320193" });
		expect(fetch.calls[0]!.url.searchParams.get("ciks")).toBe("0000320193");
	});

	it("refuses syntax EDGAR would misread, before any request", async () => {
		const fetch = reply({});
		expect((await failure(search("sec", fetch, { query: "revenue filetype:pdf" }))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});

	it("identifies as SEC_EDGAR_USER_AGENT", async () => {
		process.env.SEC_EDGAR_USER_AGENT = "Example admin@example.com";
		const fetch = reply({ hits: { hits: [] } });
		await search("sec", fetch);
		expect(fetch.calls[0]!.headers.get("user-agent")).toBe("Example admin@example.com");
	});
});

describe("gdelt", () => {
	it("maps sites and recency", async () => {
		const fetch = reply({});
		await search("gdelt", fetch, { query: "flood site:bbc.co.uk", recency: "week", limit: 5 });
		const params = fetch.calls[0]!.url.searchParams;
		expect(params.get("query")).toBe("flood domain:bbc.co.uk");
		expect(params.get("timespan")).toBe("1w");
		expect(params.get("maxrecords")).toBe("5");
	});

	it("reports a query GDELT rejects with a plain-text 200", async () => {
		const error = await failure(
			search(
				"gdelt",
				answering(() => new Response("The specified phrase is too short.")),
			),
		);
		expect(error.status).toBe(400);
		expect(error.message).toContain("too short");
	});
});

describe("papers", () => {
	const openalex = {
		results: [
			{ id: "https://openalex.org/W2", doi: "https://doi.org/10.1234/b", display_name: "Shared work on retrieval" },
		],
	};
	const crossref = {
		message: { items: [{ DOI: "10.1234/B", title: ["Shared work on retrieval"], "is-referenced-by-count": 7 }] },
	};

	it("merges one work found by several indexes and names each index's outcome", async () => {
		const fetch = answering(({ url }) => {
			if (url.hostname === "api.openalex.org") return Response.json(openalex);
			if (url.hostname === "api.crossref.org") return Response.json(crossref);
			return Response.json({ message: "down" }, { status: 500 });
		});
		const response = await search("papers", fetch, { settings: { "papers.sources": "openalex,crossref,europepmc" } });
		expect(response.sources).toHaveLength(1);
		expect(response.sources[0]!.snippet).toContain("OpenAlex + Crossref");
		expect(response.answer).toContain("Europe PMC failed");
	});

	it("sends each index only its own key", async () => {
		const fetch = reply({ results: [], data: [] });
		const keys = { openalex: "oa-fake", "semantic-scholar": "s2-fake", core: "core-fake" };
		await search("papers", fetch, { keys, settings: { "papers.sources": "openalex,semantic,core" } });
		const sent = Object.fromEntries(
			fetch.calls.map(({ url, headers }) => [
				url.hostname,
				[url.searchParams.get("api_key"), headers.get("x-api-key"), headers.get("authorization")].filter(Boolean),
			]),
		);
		expect(sent).toEqual({
			"api.openalex.org": ["oa-fake"],
			"api.semanticscholar.org": ["s2-fake"],
			"api.core.ac.uk": ["Bearer core-fake"],
		});
	});

	it("leaves nothing of a failed request's address in the answer", async () => {
		const fetch = answering(({ url }) => {
			if (url.hostname === "api.crossref.org") return Response.json(crossref);
			return Response.json({ message: `bad request ${url}` }, { status: 400 });
		});
		const { answer } = await search("papers", fetch, {
			query: "unusual-words",
			keys: { openalex: "oa-fake" },
			settings: { "papers.sources": "openalex,crossref", "papers.email": "me@example.com" },
		});
		expect(answer).toContain("OpenAlex failed");
		expect(answer).not.toMatch(/oa-fake|unusual-words|example\.com/);
	});

	it("takes sources from the plugin setting, then config.yml, then the environment", async () => {
		const asked = async (settings: Record<string, unknown> = {}) => {
			const fetch = reply({ results: [], message: { items: [] }, resultList: { result: [] } });
			await search("papers", fetch, { settings, query: `retrieval ${Math.random()}` });
			return fetch.calls.map(({ url }) => url.hostname);
		};
		process.env.PAPERS_SOURCES = "openalex";
		expect(await asked()).toEqual(["api.openalex.org"]);
		writeConfig("papers:\n  sources: crossref\n");
		expect(await asked()).toEqual(["api.crossref.org"]);
		expect(await asked({ "papers.sources": "europepmc" })).toEqual(["www.ebi.ac.uk"]);
	});

	it("counts as keyless until every chosen index has a key", () => {
		process.env.PAPERS_SOURCES = "openalex,core";
		expect(isKeyless("papers", { openalex: "a" })).toBe(true);
		expect(isKeyless("papers", { openalex: "a", core: "b" })).toBe(false);
	});
});

it("merges direct Google Scholar results into papers without exposing the key to other indexes", async () => {
	const fetch = answering(({ url }) => url.hostname === "serpapi.com"
		? Response.json({ organic_results: [{
			title: "Carbon storage", link: "https://example.com/storage",
			publication_info: { authors: [{ name: "A. Example" }], summary: "A. Example - Journal, 2025 - host" },
			inline_links: { cited_by: { total: 14 } },
		}] })
		: Response.json({ message: { items: [] } }));
	const response = await search("papers", fetch, {
		query: "carbon storage after:2024-01-01 before:2026-01-01",
		settings: { "papers.sources": "scholar,crossref" }, keys: { serpapi: "serp-test" },
	});
	expect(response.sources[0]?.title).toContain("Carbon storage");
	expect(fetch.calls.map(call => call.url.hostname).sort()).toEqual(["api.crossref.org", "serpapi.com"]);
	const direct = fetch.calls.find(call => call.url.hostname === "serpapi.com")!;
	expect(Object.fromEntries(direct.url.searchParams)).toMatchObject({
		engine: "google_scholar", api_key: "serp-test", as_ylo: "2024", as_yhi: "2025",
	});
	expect(fetch.calls.find(call => call !== direct)!.url.href).not.toContain("serp-test");
});

describe("serpapi", () => {
	const keys = { serpapi: "serp-fake" };
	const VIDEO = "dQw4w9WgXcQ";

	it("uses the light engine, and the full one for a recency filter", async () => {
		const fetch = reply({ organic_results: [] });
		await search("serpapi", fetch, { keys });
		await search("serpapi", fetch, { keys, recency: "day" });
		expect(
			fetch.calls.map(({ url }) => [url.hostname, url.searchParams.get("engine"), url.searchParams.get("tbs")]),
		).toEqual([
			["serpapi.com", "google_light", null],
			["serpapi.com", "google", "qdr:d"],
		]);
	});

	it.each<[string, string, unknown]>([
		["serpapi-scholar", "google_scholar", { organic_results: [{ title: "A", link: "https://example.com/a" }] }],
		["serpapi-news", "google_news", { news_results: [{ title: "A", link: "https://example.com/a" }] }],
		["serpapi-patents", "google_patents", { organic_results: [{ title: "A", patent_link: "https://example.com/a" }] }],
		["serpapi-forums", "google_forums", { organic_results: [{ title: "A", link: "https://example.com/a" }] }],
		["serpapi-transcript", "youtube_video_transcript", { transcript: [{ snippet: "hi", start_time_text: "0:00" }] }],
	])("%s asks SerpApi's %s engine with the user's key", async (id, engine, body) => {
		const fetch = reply(body);
		const response = await search(id, fetch, { keys, query: VIDEO });
		expect(response.authMode).toBe("api_key");
		expect(response.sources).toHaveLength(1);
		const asked = fetch.calls.filter(({ url }) => url.hostname === "serpapi.com");
		expect(asked.map(({ url }) => [url.searchParams.get("engine"), url.searchParams.get("api_key")])).toEqual([
			[engine, "serp-fake"],
		]);
		const others = fetch.calls.filter(call => !asked.includes(call));
		expect(others.map(({ url }) => url.hostname)).toEqual(id === "serpapi-transcript" ? ["www.youtube.com"] : []);
		expect(others.map(({ url }) => url.href).join()).not.toContain("serp-fake");
	});

	it.each([
		"serpapi",
		"serpapi-scholar",
		"serpapi-news",
		"serpapi-patents",
		"serpapi-forums",
		"serpapi-transcript",
	])("%s reports an exhausted quota after one request", async id => {
		const fetch = answering(() =>
			Response.json({ error: "Your account has run out of searches." }, { status: 429 }),
		);
		const error = await failure(search(id, fetch, { keys, query: VIDEO }));
		expect(error.status).toBe(429);
		expect(error.message).toContain("quota exhausted");
		expect(fetch.calls.filter(({ url }) => url.hostname === "serpapi.com")).toHaveLength(1);
	});
});

describe("firecrawl-dev", () => {
	it("does not send the key of a self-hosted Firecrawl to the hosted index", async () => {
		process.env.FIRECRAWL_BASE_URL = "http://firecrawl.test";
		const fetch = reply({ results: [] });
		await search("firecrawl-dev", fetch, {
			keys: { firecrawl: "fc-fake" },
			query: "site:github.com/oven-sh/bun crash",
		});
		const { url, headers } = fetch.calls[0]!;
		expect(url.hostname).toBe("api.firecrawl.dev");
		expect(headers.get("authorization")).toBeNull();
		expect(url.searchParams.get("repos")).toBe("oven-sh/bun");
		expect(isKeyless("firecrawl-dev", { firecrawl: "fc-fake" })).toBe(true);
	});
});

describe("own-model search", () => {
	it("asks Mistral's conversations endpoint with configured headers", async () => {
		const fetch = reply({ outputs: [] });
		await modelSearch("mistral", fetch);
		const { url, headers, body } = fetch.calls[0]!;
		expect(url.pathname).toBe("/v1/conversations");
		expect(headers.get("x-configured")).toBe("yes");
		expect(body).toMatchObject({ tools: [{ type: "web_search" }], store: false });
	});

	it.each([
		["mistral", "voxtral-small-latest"],
		["groq", "llama-3.3-70b-versatile"],
	])("refuses a %s model that cannot search, before any request", async (provider, id) => {
		const fetch = reply({});
		expect((await failure(modelSearch(provider, fetch, { model: { id } }))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});

	it("refuses Groq's regional endpoints, which have no browser_search", async () => {
		const fetch = reply({});
		const model = { baseUrl: "https://eu.groq.com/openai/v1" };
		expect((await failure(modelSearch("groq", fetch, { model }))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});

	it.each([
		[undefined, "low"],
		["off", "low"],
		["medium", "medium"],
		["xhigh", "high"],
	])("maps the thinking level %s to Groq effort %s", async (thinkingLevel, effort) => {
		const fetch = reply({ choices: [{ message: {} }] });
		await modelSearch("groq", fetch, { thinkingLevel });
		expect(fetch.calls[0]!.body.reasoning_effort).toBe(effort);
	});

	it("sends Moonshot sites and dates as filters", async () => {
		const fetch = reply({ search_results: [] });
		await failure(modelSearch("moonshot", fetch, { query: "bun site:bun.sh after:2026-01-01" }));
		expect(fetch.calls[0]!.body).toMatchObject({
			text_query: "bun",
			sites: ["bun.sh"],
			time_window: { start: "2026-01-01" },
		});
	});

	it("reports MiniMax errors that arrive with HTTP 200", async () => {
		const run = (status_code: number) => failure(modelSearch("minimax-code", reply({ base_resp: { status_code } })));
		expect((await run(1008)).status).toBe(402);
		expect((await run(1002)).status).toBe(503);
	});

	it("asks MiniMax at the host root of the model's endpoint", async () => {
		const fetch = reply({ organic: [], base_resp: { status_code: 0 } });
		await failure(modelSearch("minimax-code-cn", fetch));
		expect(fetch.calls[0]!.url.href).toBe("https://api.minimaxi.com/v1/coding_plan/search");
	});

	it.each(["venice", "qianfan"])("refuses a query %s would cut off", async provider => {
		const fetch = reply({});
		expect((await failure(modelSearch(provider, fetch, { query: "word ".repeat(100) }))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});
});
