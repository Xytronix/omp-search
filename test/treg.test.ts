/** Treg searches: only free calls, checked against the catalog, with rows of differing upstreams. */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { TREG_SEARCH_IDS, TREG_SEARCHES } from "../src/providers/treg";
import { answering, type Call, failure, hanging, isKeyless, isOffered, isolate, search } from "./helpers";

isolate();
afterEach(() => {
	setSystemTime();
});

const TOKEN = "treg-token-fake";
const keys = { treg: TOKEN };
const FREE = { "x-treg-cost-micro": "0" };
const HIT = { title: "Found", url: "https://example.com/found", snippet: "About it" };

const isCatalog = ({ url }: Call) => url.pathname.startsWith("/catalog/");

function listing({ url }: Call, change: Record<string, unknown> = {}): Response {
	const id = url.pathname.split("/").at(-1);
	return Response.json({ endpoint: { id, method: "POST", daily_free: { left: null, limit: null }, ...change } });
}

/** Treg with every search listed as free; `reply` answers the calls. */
function treg(reply: (call: Call) => Response | Promise<Response>) {
	return answering(call => (isCatalog(call) ? listing(call) : reply(call)));
}

const results = (rows: unknown, headers: Record<string, string> = FREE) =>
	treg(() => Response.json({ output: { results: rows } }, { headers }));

const refusal = (status: number, detail: Record<string, unknown>, headers: Record<string, string> = {}) =>
	Response.json({ detail }, { status, headers: { ...FREE, "x-treg-error": "1", ...headers } });

describe("free calls only", () => {
	it.each(TREG_SEARCH_IDS)("%s calls its exact catalog id with :free", async id => {
		const { endpoint, rows } = TREG_SEARCHES[id];
		const reply = [...rows].reverse().reduce<unknown>((value, key) => ({ [key]: value }), [HIT]);
		const fetch = treg(() => Response.json(reply, { headers: FREE }));
		const { sources } = await search(id, fetch, { keys });
		expect(sources.map(({ url }) => url)).toEqual([HIT.url]);
		expect(fetch.calls.map(({ url }) => url.href)).toEqual([
			`https://treg.to/catalog/endpoints/${endpoint}`,
			`https://treg.to/call/${endpoint}:free`,
		]);
	});

	it("shows the catalog neither the token nor the query", async () => {
		const fetch = results([HIT]);
		await search("treg", fetch, { keys, query: "private words" });
		const [catalog, call] = fetch.calls as [Call, Call];
		expect([...catalog.headers.values()].join(" ")).not.toContain(TOKEN);
		expect(`${catalog.url} ${catalog.body}`).not.toContain("private");
		expect(call.headers.get("x-treg-token")).toBe(TOKEN);
		expect(call.body).toEqual({ q: "private words", limit: 10 });
	});

	it.each([
		["not listed as free", { daily_free: null }],
		["another entry", { id: "treg.other" }],
	])("sends no search when the catalog entry is %s", async (_name, change) => {
		const fetch = answering(call => listing(call, change));
		expect((await failure(search("treg-x", fetch, { keys }))).message).toContain("nothing was sent");
		expect(fetch.calls.every(isCatalog)).toBe(true);
	});

	it("sends no search when the catalog cannot be read", async () => {
		const fetch = answering(() => new Response("down", { status: 500 }));
		expect((await failure(search("treg", fetch, { keys }))).status).toBe(503);
		expect(fetch.calls).toHaveLength(1);
	});

	it("asks the catalog again after ten minutes", async () => {
		const start = Date.now();
		setSystemTime(start);
		const fetch = results([HIT]);
		await search("treg", fetch, { keys });
		await search("treg", fetch, { keys });
		expect(fetch.calls.filter(isCatalog)).toHaveLength(1);
		setSystemTime(start + 11 * 60_000);
		await search("treg", fetch, { keys });
		expect(fetch.calls.filter(isCatalog)).toHaveLength(2);
	});

	it("stops every Treg search after a reported charge", async () => {
		const error = await failure(search("treg", results([HIT], { "x-treg-cost-micro": "890" }), { keys }));
		expect(error.message).toContain("reported a charge");
		const fetch = results([HIT]);
		await failure(search("treg-x", fetch, { keys }));
		expect(fetch.calls).toEqual([]);
	});

	it("does not submit after another search reports a charge during discovery", async () => {
		const fetch = answering(async call => {
			if (!isCatalog(call)) return Response.json({ output: { results: [HIT] } }, { headers: FREE });
			await failure(search("treg", results([HIT], { "x-treg-cost-micro": "1" }), { keys }));
			return listing(call);
		});
		expect((await failure(search("treg-x", fetch, { keys }))).status).toBe(402);
		expect(fetch.calls.every(isCatalog)).toBe(true);
	});

	it("neither goes on to a paid call nor repeats Treg's offer of one when the free calls are used up", async () => {
		const detail = { error: "sponsored_refused", limit_scope: "team", message: "Call treg.web.search to pay" };
		const fetch = treg(() => refusal(429, detail, { "retry-after": "3600" }));
		const error = await failure(search("treg", fetch, { keys }));
		expect(error.status).toBe(429);
		expect(error.message).toContain("retry after 3600s");
		expect(error.message).not.toContain("to pay");
		expect(fetch.calls.filter(call => !isCatalog(call))).toHaveLength(1);
	});

	it("waits once for a free slot", async () => {
		let calls = 0;
		const busy = () => refusal(429, { error: "sponsored_refused", limit_scope: "concurrency" }, { "retry-after": "0" });
		const fetch = treg(() => (++calls === 1 ? busy() : Response.json({ output: { results: [HIT] } }, { headers: FREE })));
		expect((await search("treg", fetch, { keys })).sources).toHaveLength(1);

		calls = 0;
		const full = treg(() => (calls++, busy()));
		expect((await failure(search("treg", full, { keys }))).status).toBe(429);
		expect(calls).toBe(2);
	});

	it.each([
		[400, "sponsored_not_offered", 503],
		[400, "sponsored_over_cap", 400],
		[401, "unauthorized", 401],
		[402, "route_max_cost", 402],
		[302, "moved", 502],
	])("reports HTTP %d %s without the token", async (status, code, expected) => {
		const fetch = treg(() => refusal(status, { error: code, message: `token ${TOKEN}` }));
		const error = await failure(search("treg", fetch, { keys }));
		expect(error.status).toBe(expected);
		expect(error.message).not.toContain(TOKEN);
	});

	it("needs a token", async () => {
		expect(await isOffered("treg-x")).toBe(false);
		expect(await isOffered("treg-x", keys)).toBe(true);
		expect(isKeyless("treg-x", keys)).toBe(false);
	});

	it("ends at the timeout", async () => {
		expect((await failure(search("treg", hanging, { keys, timeoutMs: 30 }))).name).toBe("TimeoutError");
	});
});

describe("results", () => {
	it("tells an empty answer from one the free limit cut short", async () => {
		expect((await search("treg", results([]), { keys })).sources).toEqual([]);
		const stopped = results([], { ...FREE, "x-treg-route-stopped": "free_call_limit" });
		expect((await failure(search("treg", stopped, { keys }))).status).toBe(429);
	});

	it.each([[{ output: {} }], [{ output: { results: [{ title: "No address" }] } }]])(
		"reports an unknown format %#",
		async body => {
			const fetch = treg(() => Response.json(body, { headers: FREE }));
			expect((await failure(search("treg", fetch, { keys }))).status).toBe(502);
		},
	);

	it("reads the field names of different upstreams and drops repeats", async () => {
		const { sources } = await search("treg", results([
			{ name: "Linkup", url: "https://a.example/", content: "A" },
			{ title: "Serper", link: "https://b.example/", snippet: "B" },
			{ title: "Diffbot", pageUrl: "https://c.example/", content: "C" },
			{ title: "Parallel", url: "https://d.example/", excerpts: ["D1", "D2"] },
			{ title: "Again", url: "https://a.example/" },
			{ title: "Script", url: "javascript:alert(1)" },
		]), { keys });
		expect(sources.map(({ title, snippet }) => [title, snippet])).toEqual([
			["Linkup", "A"], ["Serper", "B"], ["Diffbot", "C"], ["Parallel", "D1 … D2"],
		]);
	});

	it("links to the X post, whichever upstream answered", async () => {
		const posts = [
			{ tweet_id: "2080378182469857576", screen_name: "OpenAI", text: "First" },
			{ id: "2101246259504021713", authorUsername: "someone", text: "Second", createdUtc: 1789811122 },
			// Digits were lost in a JSON number, so the given link stands.
			{ id: 2101246259504021713, url: "https://x.com/i/web/status/2101246259504021799", text: "Third" },
		];
		const fetch = treg(() => Response.json({ output: { posts } }, { headers: FREE }));
		const { sources } = await search("treg-x", fetch, { keys, query: "from:OpenAI voice since:2026-01-02 until:2026-02-01" });
		expect(sources.map(({ url }) => url)).toEqual([
			"https://x.com/OpenAI/status/2080378182469857576",
			"https://x.com/someone/status/2101246259504021713",
			"https://x.com/i/web/status/2101246259504021799",
		]);
		expect(sources[0]!.title).toBe("OpenAI: First");
		expect(sources[1]!.publishedDate).toBe(new Date(1789811122_000).toISOString());
		expect(fetch.calls.at(-1)!.body).toEqual({ q: "from:OpenAI voice since:2026-01-02 until:2026-02-01" });
	});

	it("links to the Reddit thread, not the page it is about", async () => {
		const posts = [{ title: "T", url: "https://news.example/a", permalink: "/r/bun/comments/1/t/" }];
		const fetch = treg(() => Response.json({ output: { posts } }, { headers: FREE }));
		const { sources } = await search("treg-reddit", fetch, { keys });
		expect(sources[0]!.url).toBe("https://www.reddit.com/r/bun/comments/1/t/");
	});

	it("drops dated results outside the period and keeps undated ones", async () => {
		setSystemTime(new Date("2026-06-15T00:00:00Z"));
		const { sources } = await search("treg-publications", results([
			{ title: "Old", url: "https://a.example/", published_date: "2020-01-01" },
			{ title: "New", url: "https://b.example/", published_date: "2026-06-14" },
			{ title: "Ago", url: "https://c.example/", date: "3 months ago" },
			{ title: "Year", url: "https://d.example/", year: 2026 },
			{ title: "Undated", url: "https://e.example/" },
		]), { keys, recency: "week" });
		expect(sources.map(({ title }) => title)).toEqual(["New", "Year", "Undated"]);
	});

	it("keeps to the limit", async () => {
		const rows = Array.from({ length: 40 }, (_, n) => ({ title: `${n}`, url: `https://example.com/${n}` }));
		const fetch = results(rows);
		expect((await search("treg", fetch, { keys, limit: 100 })).sources).toHaveLength(20);
		expect(fetch.calls.at(-1)!.body.limit).toBe(20);
	});
});
