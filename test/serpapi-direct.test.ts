/** SerpApi's verticals and transcripts on the user's own key: requests, results, limits and failures. */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { searchSerpApiDirect, type SerpApiDirectId } from "../src/providers/serpapi-direct";
import { parseSearchQuery } from "../src/search/query";
import type { FetchImpl, SearchParams } from "../src/search/types";
import { answering, type Call, failure, hanging } from "./helpers";

const KEY = "serp-key-fake";
const VIDEO = "dQw4w9WgXcQ";
const VERTICALS = ["serpapi-scholar", "serpapi-news", "serpapi-patents", "serpapi-forums"] as const;

function run(id: SerpApiDirectId, fetch: FetchImpl, query = "solar panel", params: Partial<SearchParams> = {}) {
	return searchSerpApiDirect(id, { query, parsedQuery: parseSearchQuery(query), fetch, timeoutMs: 5_000, ...params }, KEY);
}

const reply = (body: unknown) => answering(() => Response.json(body));

/** The engine parameters of the request a search sends. */
async function sent(id: SerpApiDirectId, query: string, params?: Partial<SearchParams>) {
	const fetch = reply({ error: "Google hasn't returned any results for this query." });
	await failure(run(id, fetch, query, params));
	const { json_restrictor, api_key, ...rest } = Object.fromEntries(fetch.calls[0]!.url.searchParams);
	expect(json_restrictor).toContain("error");
	expect(api_key).toBe(KEY);
	return rest;
}

afterEach(() => {
	setSystemTime();
});

describe("scholar", () => {
	it("turns dates into whole years, the exclusive upper bound included", async () => {
		expect(await sent("serpapi-scholar", "solar after:2020-06-01 before:2024-01-01", { limit: 5 })).toEqual({
			engine: "google_scholar",
			q: "solar",
			num: "5",
			as_ylo: "2020",
			as_yhi: "2023",
		});
	});

	it("keeps Scholar's own operators quoted next to other directives", async () => {
		const query = await sent("serpapi-scholar", 'author:"D Knuth" sorting -survey lang:de');
		expect(query).toMatchObject({ q: 'author:"D Knuth" sorting -survey', lr: "lang_de" });
	});

	it("reads byline, citations and PDF", async () => {
		const { sources, authMode } = await run(
			"serpapi-scholar",
			reply({
				organic_results: [
					{
						title: "Machine learning",
						link: "https://books.example.com/ml",
						snippet: "… from data",
						publication_info: { summary: "ZH Zhou - 2021 - books.example.com", authors: [{ name: "ZH Zhou" }] },
						inline_links: { cited_by: { total: 3318 } },
						resources: [
							{ file_format: "HTML", link: "https://example.com/html" },
							{ file_format: "PDF", link: "https://example.com/ml.pdf" },
						],
					},
					{ title: "[CITATION] No link" },
				],
			}),
		);
		expect(authMode).toBe("api_key");
		expect(sources).toHaveLength(1);
		expect(sources[0]).toMatchObject({
			title: "Machine learning",
			url: "https://books.example.com/ml",
			author: "ZH Zhou",
			publishedDate: "2021",
			snippet:
				"ZH Zhou - 2021 - books.example.com · Cited by 3318 · PDF: https://example.com/ml.pdf\n… from data",
		});
	});
});

describe("news", () => {
	it("sends recency and dates as operators", async () => {
		expect(await sent("serpapi-news", "flood site:bbc.co.uk after:2026-01-01", { recency: "week" })).toEqual({
			engine: "google_news",
			q: "flood site:bbc.co.uk after:2026-01-01 when:7d",
		});
	});

	it("lists every event's lead article before further coverage", async () => {
		const article = (name: string) => ({
			title: name,
			link: `https://news.example.com/${name}`,
			source: { name: "Paper", authors: ["A. Writer"] },
			iso_date: "2026-01-02T15:30:13Z",
		});
		const fetch = reply({
			news_results: [
				{ title: "Event", highlight: article("lead"), stories: [article("lead"), article("more")] },
				article("single"),
			],
		});
		const { sources } = await run("serpapi-news", fetch);
		expect(sources.map(source => source.title)).toEqual(["lead", "single", "more"]);
		expect(sources[0]).toMatchObject({
			author: "Paper",
			publishedDate: "2026-01-02T15:30:13Z",
			snippet: "By: A. Writer",
		});
		expect((await run("serpapi-news", fetch, "x", { limit: 2 })).sources.map(source => source.title)).toEqual([
			"lead",
			"single",
		]);
	});
});

describe("patents", () => {
	it("sends names, codes and dates as parameters", async () => {
		const query =
			'battery inventor:"Doe, John" inventor:Smith assignee:"Green Plus" country:us,wo status:grant lang:en after:2020-01-01 before:2021-01-01';
		expect(await sent("serpapi-patents", query, { limit: 3 })).toEqual({
			engine: "google_patents",
			q: "battery",
			num: "10",
			inventor: "(Doe, John),Smith",
			assignee: "Green Plus",
			country: "US,WO",
			status: "GRANT",
			language: "ENGLISH",
			after: "publication:20200101",
			before: "publication:20201231",
		});
	});

	it("leaves Google Patents' boolean syntax intact when a date is taken out", async () => {
		const query = await sent("serpapi-patents", "TI=(safety belt) NEAR/5 (baby OR child) after:2020-01-01");
		expect(query.q).toBe("TI=(safety belt) NEAR/5 (baby OR child)");
	});

	it("drops web operators patents lack, and takes a date written with a space", async () => {
		const query = await sent("serpapi-patents", 'cell site:example.com intitle:"solid state" after: 2020-01-01');
		expect(query).toMatchObject({ q: 'cell TI=("solid state")', after: "publication:20200101" });
	});

	it("does not turn an alternative or an exclusion into a filter for all results", async () => {
		const query = await sent("serpapi-patents", "battery OR inventor:Smith -assignee:Acme");
		expect(query.q).toBe("battery OR inventor:Smith -assignee:Acme");
		expect(query).not.toHaveProperty("inventor");
		expect(query).not.toHaveProperty("assignee");
	});

	it("searches by inventor alone, but refuses a date alone before any request", async () => {
		expect(await sent("serpapi-patents", "inventor:Smith")).toMatchObject({ inventor: "Smith" });
		const fetch = reply({});
		expect((await failure(run("serpapi-patents", fetch, "after:2020-01-01"))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});

	it("applies the later of recency and after:", async () => {
		setSystemTime(new Date("2026-06-15T12:00:00Z"));
		const after = async (query: string) => (await sent("serpapi-patents", query, { recency: "month" })).after;
		expect(await after("battery after:2020-01-01")).toBe("publication:20260516");
		expect(await after("battery after:2026-06-01")).toBe("publication:20260601");
	});

	it("reads the patent's page, people, dates and PDF", async () => {
		const { sources } = await run(
			"serpapi-patents",
			reply({
				organic_results: [
					{
						title: "Solar tracker",
						patent_link: "https://patents.google.com/patent/EP1/en",
						publication_number: "EP1",
						inventor: "Y Park",
						assignee: "Green Plus",
						filing_date: "2009-12-04",
						publication_date: "2010-12-22",
						pdf: "https://example.com/EP1.pdf",
					},
				],
			}),
		);
		expect(sources[0]).toMatchObject({
			url: "https://patents.google.com/patent/EP1/en",
			author: "Green Plus",
			publishedDate: "2010-12-22",
			snippet: "EP1 · Inventor: Y Park · Filed: 2009-12-04 · PDF: https://example.com/EP1.pdf",
		});
	});
});

describe("forums", () => {
	it("sends a period, or explicit dates, never both", async () => {
		expect(await sent("serpapi-forums", "espresso", { recency: "month" })).toEqual({
			engine: "google_forums",
			q: "espresso",
			period_unit: "m",
		});
		setSystemTime(new Date("2026-06-15T12:00:00Z"));
		expect(await sent("serpapi-forums", "espresso before:2026-06-10", { recency: "week" })).toEqual({
			engine: "google_forums",
			q: "espresso",
			start_date: "20260608",
			end_date: "20260609",
		});
	});

	const page = (start: number, next = true) => ({
		organic_results: Array.from({ length: 10 }, (_, index) => ({
			title: `Thread ${start + index}`,
			link: `https://forum.example.com/${start + index}`,
		})),
		serpapi_pagination: next ? { next: "https://serpapi.com/search.json?start=10" } : { current: 1 },
	});
	const paged = (next?: boolean) =>
		answering(({ url }) => Response.json(page(Number(url.searchParams.get("start") ?? 0), next)));

	it("asks for a second, separately billed page only when the limit needs it", async () => {
		const one = paged();
		expect((await run("serpapi-forums", one, "x", { limit: 10 })).sources).toHaveLength(10);
		expect(one.calls).toHaveLength(1);

		const two = paged();
		const { sources } = await run("serpapi-forums", two, "x", { limit: 100 });
		expect(two.calls.map(({ url }) => url.searchParams.get("start"))).toEqual([null, "10"]);
		expect(sources).toHaveLength(20);

		const last = paged(false);
		expect((await run("serpapi-forums", last, "x", { limit: 20 })).sources).toHaveLength(10);
		expect(last.calls).toHaveLength(1);
	});

	it("reads the thread's age and best answers", async () => {
		const { sources } = await run(
			"serpapi-forums",
			reply({
				organic_results: [
					{
						title: "Brewing guide",
						link: "https://forum.example.com/1",
						source: "Reddit · r/Coffee",
						displayed_meta: "40+ comments · 14 years ago",
						answers: [
							{ answer: "Grind finer.", votes: 12, top_answer: true, link: "https://forum.example.com/1#a" },
							{ answer: "Second" },
							{ answer: "Third" },
						],
					},
				],
			}),
		);
		expect(sources[0]).toMatchObject({
			author: "Reddit · r/Coffee",
			publishedDate: "14 years ago",
			snippet:
				"40+ comments · 14 years ago\nTop answer (12 votes): Grind finer. https://forum.example.com/1#a\nAnswer: Second",
		});
	});
});

describe("transcript", () => {
	const isOEmbed = ({ url }: Call) => url.hostname === "www.youtube.com";
	const transcript = (body: unknown) =>
		answering(call => Response.json(isOEmbed(call) ? { title: "Talk", author_name: "Channel" } : body));

	it("renders chapters and timestamped lines, with the language it fell back to", async () => {
		const fetch = transcript({
			transcript: [
				{ snippet: "hello\nthere", start_time_text: "0:00" },
				{ snippet: "bye", start_time_text: "1:02" },
			],
			chapters: [{ chapter: "Intro", start_time_text: "0:00" }],
			available_transcripts: [{ language_code: "de" }, { language_code: "en", type: "asr", selected: true }],
		});
		const { answer, sources } = await run("serpapi-transcript", fetch, `https://youtu.be/${VIDEO} lang:zh-Hans`);
		const request = fetch.calls.find(call => !isOEmbed(call))!;
		expect(Object.fromEntries(request.url.searchParams)).toMatchObject({
			engine: "youtube_video_transcript",
			v: VIDEO,
			language_code: "zh-Hans",
		});
		expect(answer).toContain("**Language:** en (auto-generated, zh-Hans is not available)");
		expect(answer).toContain("- 0:00 Intro");
		expect(answer).toContain("0:00 hello there\n1:02 bye\n");
		expect(sources).toEqual([
			{ title: "Talk", url: `https://www.youtube.com/watch?v=${VIDEO}`, author: "Channel" },
		]);
		expect(fetch.calls.filter(isOEmbed).map(({ url }) => url.href).join()).not.toContain(KEY);
	});

	it("takes a video id that starts with a dash", async () => {
		const fetch = transcript({ transcript: [{ snippet: "hi", start_time_text: "0:00" }] });
		const { sources } = await run("serpapi-transcript", fetch, "-w4w9WgXcQ_");
		expect(sources[0]!.url).toEndWith("?v=-w4w9WgXcQ_");
	});

	it("cuts an endless transcript and says so", async () => {
		const segment = { snippet: "x".repeat(1_000), start_time_text: "0:00" };
		const { answer } = await run("serpapi-transcript", transcript({ transcript: Array(400).fill(segment) }), VIDEO);
		expect(answer!.length).toBeLessThan(300_000);
		expect(answer).toMatch(/Transcript cut after \d+ of 400 segments/);
	});

	it("survives a failing title lookup", async () => {
		const fetch = answering(call => {
			if (isOEmbed(call)) throw new Error("down");
			return Response.json({ transcript: [{ snippet: "hi", start_time_text: "0:00" }] });
		});
		expect((await run("serpapi-transcript", fetch, VIDEO)).sources[0]!.title).toBe(`YouTube video ${VIDEO}`);
	});

	it("refuses anything but a video before any request, and reports a video without captions", async () => {
		const fetch = transcript({ transcript: [] });
		expect((await failure(run("serpapi-transcript", fetch, "some talk"))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
		expect((await failure(run("serpapi-transcript", fetch, VIDEO))).status).toBe(404);
	});
});

it("rejects a SerpApi response above the transport budget before rendering", async () => {
	const oversized = reply({ organic_results: [{ snippet: "s".repeat(2 * 1024 * 1024) }] });
	expect((await failure(run("serpapi-scholar", oversized))).message).toContain("exceeded 2 MiB");
});

describe.each(VERTICALS)("%s results", id => {
	const list = id === "serpapi-news" ? "news_results" : "organic_results";
	const link = id === "serpapi-patents" ? "patent_link" : "link";

	it("caps the count and the text, and drops repeats and links that are not web pages", async () => {
		const entries = Array.from({ length: 40 }, (_, index) => ({
			title: "t".repeat(500),
			snippet: "s".repeat(2_000),
			[link]: `https://example.com/${index}`,
		}));
		const bad = [
			{ title: "Script", [link]: "javascript:alert(1)" },
			{ [link]: "https://example.com/untitled" },
			"not an object",
		];
		const fetch = reply({ [list]: [...bad, entries[0], ...entries] });
		const { sources } = await run(id, fetch, "x", { limit: 500 });
		expect(sources.map(source => source.url)).toEqual(
			Array.from({ length: 20 }, (_, index) => `https://example.com/${index}`),
		);
		expect(sources[0]!.title.length).toBeLessThanOrEqual(300);
		expect(sources[0]!.snippet!.length).toBeLessThanOrEqual(1_000);
	});

	it.each([
		["no results", { error: "Google hasn't returned any results for this query." }],
		["an empty list", { [list]: [] }],
	])("reports %s as 204", async (_name, body) => {
		expect((await failure(run(id, reply(body)))).status).toBe(204);
	});
});

describe.each([...VERTICALS, "serpapi-transcript"] as const)("%s failures", id => {
	const fails = (fetch: FetchImpl, params?: Partial<SearchParams>) => failure(run(id, fetch, VIDEO, params));

	it("keeps status and provider, and leaves the key out of a short message", async () => {
		const echo = (status: number) =>
			answering(({ url }) => Response.json({ error: `bad ${url} ${KEY} ${"x".repeat(5_000)}` }, { status }));
		for (const [status, expected] of [
			[200, 400],
			[401, 401],
			[429, 429],
			[500, 500],
		] as const) {
			const error = await fails(echo(status));
			expect(error).toMatchObject({ name: "SearchProviderError", provider: id, status: expected });
			expect(error.message).not.toContain(KEY);
			expect(error.message.length).toBeLessThan(700);
		}
		const refused = await fails(
			answering(({ url }) => {
				throw new Error(`Unable to connect to ${url}`);
			}),
		);
		expect(refused.message).not.toContain(KEY);
	});

	it("names an exhausted quota and refuses a reply that is not JSON", async () => {
		const quota = answering(() =>
			Response.json({ error: "Your account has run out of searches." }, { status: 429 }),
		);
		expect((await fails(quota)).message).toContain("quota exhausted");
		expect((await fails(answering(() => new Response("<html>")))).status).toBe(502);
	});

	it("ends at the timeout and when cancelled", async () => {
		expect((await fails(hanging, { timeoutMs: 30 })).name).toBe("TimeoutError");
		expect((await fails(hanging, { signal: AbortSignal.abort() })).name).toBe("AbortError");
	});
});
