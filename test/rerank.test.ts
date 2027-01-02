/** Merging, reranking with its limits, the `combined` provider and the hook for omp's own searches. */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import type { SearchHost } from "../src/hook";
import { registerProviders } from "../src/register";
import { createReranker, parseRerankConfig } from "../src/rerank";
import { mergeSources, pageKey } from "../src/search/merge";
import type { FetchImpl } from "../src/search/types";
import { answering, type Call, failure, hanging, isKeyless, isolate, isOffered, load, search } from "./helpers";

const { writeConfig } = isolate();

const URL_RERANK = "https://rerank.test/v1/rerank";
const VARIABLE = "OMP_SEARCH_TEST_RERANK_KEY";
const KEY = "rerank-key-fake";
const BASE = { url: URL_RERANK, model: "ranker", headers: { Authorization: `Bearer \${${VARIABLE}}` } };

beforeEach(() => {
	process.env[VARIABLE] = KEY;
});
afterEach(() => {
	delete process.env[VARIABLE];
	setSystemTime();
});

function reranker(settings: Record<string, unknown> = {}) {
	const problems: string[] = [];
	const config = parseRerankConfig({ ...BASE, ...settings }, problems);
	expect(problems).toEqual([]);
	return createReranker(config!);
}

const page = (name: string, snippet?: string) => ({ title: name, url: `https://${name}.example/`, snippet });
const PAGES = [page("a"), page("b"), page("c")];
const { signal } = new AbortController();

/** Scores by document position. */
const scoring = (...scores: number[]) =>
	answering(() => Response.json({ results: scores.map((relevance_score, index) => ({ index, relevance_score })) }));

describe("mergeSources", () => {
	it("treats variants of an address as one page but not other pages", () => {
		const key = pageKey("https://example.com/a");
		for (const same of ["http://www.example.com/a/", "https://example.com/a#part", "https://example.com/a?utm_source=x"]) {
			expect(pageKey(same)).toBe(key);
		}
		for (const other of ["https://example.com/A", "https://example.com/a?id=1", "https://example.com:8443/a"]) {
			expect(pageKey(other)).not.toBe(key);
		}
	});

	it("puts pages several engines found first and keeps ties in order", () => {
		const merged = mergeSources([[page("a"), page("b")], [page("c"), page("b")]]);
		expect(merged.map(({ title }) => title)).toEqual(["b", "a", "c"]);
	});

	it("takes title and address from the same, best ranked result", () => {
		const first = [page("x"), { title: "Low", url: "https://www.example.com/p/", snippet: "a longer snippet" }];
		const second = [{ title: "High", url: "https://example.com/p", snippet: "short" }];
		expect(mergeSources([first, second])[0]).toMatchObject({
			title: "High",
			url: "https://example.com/p",
			snippet: "a longer snippet",
		});
		expect(first[1]!.title).toBe("Low");
	});

	it("counts an engine once for a page it lists twice", () => {
		const twice = [page("z"), page("a"), page("a")];
		expect(mergeSources([twice]).map(({ title }) => title)).toEqual(["z", "a"]);
	});
});

describe("settings", () => {
	it.each([
		[{ url: "http://rerank.test/" }, "https"],
		[{ url: "http://rerank.test/", headers: undefined }, "https"],
		[{ headers: { Authorization: "Bearer pasted-secret" } }, "environment variable"],
		[{ model: "" }, "model"],
		[{ send: "everything" }, "send"],
		[{ native: "yes" }, "native"],
		[{ maxPerDay: 0 }, "maxPerDay"],
		[{ maxPerDya: 5 }, "not a known key"],
	])("refuses %p", (settings, reason) => {
		const problems: string[] = [];
		expect(parseRerankConfig({ ...BASE, ...settings }, problems)).toBeUndefined();
		expect(problems.join("\n")).toContain(reason);
		expect(problems.join("\n")).not.toContain("pasted-secret");
	});

	it("takes a server on this machine without a key, and is off by default", () => {
		const problems: string[] = [];
		expect(parseRerankConfig({ url: "http://127.0.0.1:8080/rerank", model: "m" }, problems)).toMatchObject({
			native: false,
			snippets: false,
		});
		expect(parseRerankConfig(undefined, problems)).toBeUndefined();
		expect(problems).toEqual([]);
	});
});

describe("reranking", () => {
	it("orders by score and keeps equal scores in order", async () => {
		const fetch = scoring(0.1, 0.9, 0.1);
		expect(await reranker()({ query: "q", sources: PAGES, signal, fetch })).toEqual({ order: [1, 0, 2] });
		expect(fetch.calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
	});

	it("sends search words and titles, no filters, addresses or snippets", async () => {
		const fetch = scoring(1, 2, 3);
		const sources = [page("a", "secret snippet"), { ...page("b"), title: "See https://b.example/x now" }, page("c")];
		await reranker()({ query: "bun site:wiki.corp.example https://host.example/t", sources, signal, fetch });
		expect(fetch.calls[0]!.body).toEqual({ model: "ranker", query: "bun", documents: ["a", "See now", "c"] });
	});

	it("sends snippets when allowed", async () => {
		const fetch = scoring(1, 2);
		await reranker({ send: "snippets" })({ query: "q", sources: [page("a", "text"), page("b")], signal, fetch });
		expect(fetch.calls[0]!.body.documents).toEqual(["a text", "b"]);
	});

	it("sends nothing about private hosts and leaves those results in place", async () => {
		const hidden = ["http://10.0.0.5/x", "https://wiki.corp/x", "http://intranet/x", "http://[fd00::1]/x"];
		const sources = [page("a"), ...hidden.map(url => ({ title: `private ${url}`, url })), page("b")];
		const fetch = scoring(1, 2);
		const { order } = await reranker()({ query: "q", sources, signal, fetch });
		expect(fetch.calls[0]!.body.documents).toEqual(["a", "b"]);
		expect(order).toEqual([5, 1, 2, 3, 4, 0]);
	});

	it("stays within the candidate and character limits", async () => {
		const few = scoring(1, 2);
		expect((await reranker({ maxCandidates: 2 })({ query: "q", sources: PAGES, signal, fetch: few })).order).toEqual([1, 0, 2]);
		const long = PAGES.map(source => ({ ...source, title: source.title.repeat(300) }));
		const short = answering(() => Response.json({ results: [] }));
		expect((await reranker({ maxChars: 500 })({ query: "q", sources: long, signal, fetch: short })).skipped).toBeDefined();
		expect(short.calls).toEqual([]);
	});

	it("appends results the endpoint left out", async () => {
		const fetch = answering(() => Response.json({ data: [{ index: 2, relevance_score: 0.5 }] }));
		expect((await reranker()({ query: "q", sources: PAGES, signal, fetch })).order).toEqual([2, 0, 1]);
	});

	it("sends no more than the daily number of requests", async () => {
		setSystemTime(new Date("2026-06-15T12:00:00Z"));
		const fetch = scoring(1, 2, 3);
		const rerank = reranker({ maxPerDay: 1 });
		await rerank({ query: "one", sources: PAGES, signal, fetch });
		expect(await rerank({ query: "two", sources: PAGES, signal, fetch })).toEqual({
			order: [0, 1, 2],
			skipped: expect.stringContaining("limit of 1"),
		});
		setSystemTime(new Date("2026-06-16T12:00:00Z"));
		expect((await rerank({ query: "two", sources: PAGES, signal, fetch })).skipped).toBeUndefined();
		expect(fetch.calls).toHaveLength(2);
	});

	it("reuses a ranking of the same results", async () => {
		const fetch = scoring(1, 2, 3);
		const rerank = reranker();
		await rerank({ query: "q", sources: PAGES, signal, fetch });
		expect((await rerank({ query: "q", sources: PAGES.toReversed(), signal, fetch })).order).toEqual([0, 1, 2]);
		expect((await rerank({ query: "q", sources: PAGES.slice(0, 2), signal, fetch })).order).toEqual([1, 0]);
		expect(fetch.calls).toHaveLength(1);
	});

	const replies: [string, FetchImpl][] = [
		["an error", answering(() => new Response("no", { status: 500 }))],
		["a redirect", answering(() => new Response(null, { status: 302, headers: { location: "https://other.test/" } }))],
		["prose", answering(() => new Response("hello"))],
		["an index out of range", answering(() => Response.json({ results: [{ index: 3, relevance_score: 1 }] }))],
		["a repeated index", scoringTwice()],
		["a missing score", answering(() => Response.json({ results: [{ index: 0 }] }))],
		["no answer", hanging],
	];
	function scoringTwice(): FetchImpl {
		return answering(() =>
			Response.json({ results: [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 2 }] }),
		);
	}
	it.each(replies)("keeps the order after %s and then rests", async (_name, broken) => {
		const start = Date.now();
		const rerank = reranker({ timeoutMs: 100 });
		const result = await rerank({ query: "q", sources: PAGES, signal, fetch: broken });
		expect(result).toEqual({ order: [0, 1, 2], skipped: expect.any(String) });
		const fetch = scoring(1, 2, 3);
		expect((await rerank({ query: "q", sources: PAGES, signal, fetch })).skipped).toContain("failed recently");
		expect(fetch.calls).toEqual([]);
		setSystemTime(start + 6 * 60_000);
		expect((await rerank({ query: "q", sources: PAGES, signal, fetch })).order).toEqual([2, 1, 0]);
	});

	it("sends nothing without its key", async () => {
		delete process.env[VARIABLE];
		const fetch = scoring(1, 2, 3);
		expect((await reranker()({ query: "q", sources: PAGES, signal, fetch })).skipped).toBeDefined();
		expect(fetch.calls).toEqual([]);
	});

	it("ends when cancelled", async () => {
		const controller = new AbortController();
		const run = failure(reranker()({ query: "q", sources: PAGES, signal: controller.signal, fetch: hanging }));
		controller.abort();
		expect((await run).name).toBe("AbortError");
	});
});

describe("combined", () => {
	const keys = { serpapi: "serp-key-fake", treg: "treg-token-fake" };
	const config = (extra: object = {}) => writeConfig(JSON.stringify({ combine: { sources: ["serpapi", "treg"] }, ...extra }));

	/** SerpApi finds one and two, Treg two and three. */
	function network(override: (call: Call) => Response | undefined = () => undefined) {
		return answering(call => {
			const special = override(call);
			if (special) return special;
			const { host, pathname } = call.url;
			if (host === "serpapi.com") {
				return Response.json({
					organic_results: [
						{ title: "One", link: "https://one.example/" },
						{ title: "Two", link: "https://www.two.example/p/" },
					],
				});
			}
			if (host === "rerank.test") {
				const results = call.body.documents.map((_: string, index: number) => ({ index, relevance_score: index }));
				return Response.json({ results });
			}
			if (pathname.startsWith("/catalog/")) {
				return Response.json({ endpoint: { id: pathname.split("/").at(-1), method: "POST", daily_free: {} } });
			}
			const results = [{ title: "Two again", url: "https://two.example/p" }, { title: "Three", url: "https://three.example/" }];
			return Response.json({ output: { results } }, { headers: { "x-treg-cost-micro": "0" } });
		});
	}
	const urls = (sources: readonly { url: string }[]) => sources.map(({ url }) => url);

	it("exists only when sources are listed, and names a faulty list", () => {
		expect(load().engines.has("combined")).toBe(false);
		config();
		expect(load()).toMatchObject({ errors: [] });
		expect(load().engines.has("combined")).toBe(true);
		for (const sources of [["sec"], ["sec", "nowhere"], ["sec", "combined"], ["sec", "serpapi-transcript"]]) {
			writeConfig(JSON.stringify({ combine: { sources } }));
			const { engines, errors } = load();
			expect(engines.has("combined")).toBe(false);
			expect(errors.join()).toContain("combine.sources");
		}
	});

	it("merges the sources without a reranker", async () => {
		config();
		const fetch = network();
		const { sources, answer } = await search("combined", fetch, { keys });
		expect(urls(sources)).toEqual(["https://two.example/p", "https://one.example/", "https://three.example/"]);
		expect(answer).toBe("Results by source: SerpApi: 2; Treg Web: 2.");
		expect(fetch.calls.some(({ url }) => url.host === "rerank.test")).toBe(false);
	});

	it("reranks before cutting to the limit", async () => {
		config({ searchRerank: BASE });
		const { sources, answer } = await search("combined", network(), { keys, limit: 1 });
		expect(urls(sources)).toEqual(["https://three.example/"]);
		expect(answer).toContain("Reranked by meaning");
	});

	it("keeps the merged results when reranking fails", async () => {
		config({ searchRerank: BASE });
		const fetch = network(({ url }) => (url.host === "rerank.test" ? new Response(null, { status: 500 }) : undefined));
		const { sources, answer } = await search("combined", fetch, { keys });
		expect(sources).toHaveLength(3);
		expect(answer).toContain("Not reranked");
	});

	it("applies the query's filters before reranking and says when nothing is left", async () => {
		config({ searchRerank: BASE });
		const fetch = network();
		expect(urls((await search("combined", fetch, { keys, query: "bun site:one.example" })).sources)).toEqual(["https://one.example/"]);
		const none = await search("combined", fetch, { keys, query: "bun site:none.example" });
		expect(none.sources).toEqual([]);
		expect(none.answer).toContain("None matched `site:none.example`");
	});

	it("goes on without a source that fails or has no key", async () => {
		config();
		const broken = network(({ url }) => (url.host === "serpapi.com" ? new Response("{}", { status: 500 }) : undefined));
		const { sources, answer } = await search("combined", broken, { keys });
		expect(sources).toHaveLength(2);
		expect(answer).toContain("SerpApi: failed");
		expect(answer).not.toContain(keys.serpapi);

		const keyless = await search("combined", network(), { keys: { serpapi: keys.serpapi } });
		expect(keyless.sources).toHaveLength(2);
		expect(keyless.answer).toContain("Treg Web: needs TREG_TOKEN");
	});

	it("fails when no source answers", async () => {
		config();
		const error = await failure(search("combined", network(() => new Response("{}", { status: 500 })), { keys }));
		expect(error.status).toBe(503);
	});

	it("is offered with one usable source and counts as keyless with one keyless source", async () => {
		config();
		expect(await isOffered("combined")).toBe(false);
		expect(await isOffered("combined", { treg: keys.treg })).toBe(true);
		expect(isKeyless("combined", keys)).toBe(false);
		writeConfig(JSON.stringify({ combine: { sources: ["treg", "gdelt"] } }));
		expect(isKeyless("combined", keys)).toBe(true);
	});
});

describe("omp's own searches", () => {
	type Hook = Parameters<NonNullable<SearchHost["registerSearchReranker"]>>[0];

	function hook(withApi = true): { hook?: Hook; errors: string[] } {
		const seen: { hook?: Hook; errors: string[] } = { hook: undefined, errors: [] };
		registerProviders({
			registerSearchProvider() {},
			registerProvider() {},
			logger: { error: message => seen.errors.push(message) },
			...(withApi && {
				registerSearchReranker: (rerank: Hook) => {
					seen.hook = rerank;
				},
			}),
		});
		return seen;
	}

	it("registers only when `native` is on and omp has the hook", () => {
		expect(hook().hook).toBeUndefined();
		writeConfig(JSON.stringify({ searchRerank: BASE }));
		expect(hook().hook).toBeUndefined();
		writeConfig(JSON.stringify({ searchRerank: { ...BASE, native: true } }));
		expect(hook().hook).toBeFunction();
		expect(hook(false).errors).toEqual([]);
		writeConfig(JSON.stringify({ searchRerank: { ...BASE, native: true, maxChars: 1 } }));
		expect(hook()).toMatchObject({ hook: undefined, errors: [expect.stringContaining("maxChars")] });
	});

	it("returns indices, or none to keep the order", async () => {
		writeConfig(JSON.stringify({ searchRerank: { ...BASE, native: true } }));
		const rerank = hook().hook!;
		const realFetch = globalThis.fetch;
		try {
			globalThis.fetch = scoring(1, 2, 3) as unknown as typeof globalThis.fetch;
			expect(await rerank({ query: "q", sources: PAGES, signal })).toEqual([2, 1, 0]);
			expect(await rerank({ query: "q", sources: PAGES.slice(0, 1), signal })).toEqual([]);
			expect(await rerank({ query: "q", sources: PAGES, signal: AbortSignal.abort() })).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
