/** Context.dev web search: requests with and without a key, results, limits and failures. */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { searchContext } from "../src/providers/context";
import { parseSearchQuery } from "../src/search/query";
import type { FetchImpl, SearchParams } from "../src/search/types";
import { answering, failure, hanging } from "./helpers";

const KEY = "context-key-fake";
const REQUEST_ID = "5b1f6c0e-8a37-4f0b-9b0e-2f6f5a3f9a11";

const page = (index: number) => ({
	url: `https://example.com/${index}`,
	title: `Page ${index}`,
	description: `About ${index}`,
	published_at: null,
	entities: [],
});

const reply = (results: unknown[]) =>
	answering(() => Response.json({ results, next_cursor: null, request_id: REQUEST_ID }));

function run(fetch: FetchImpl, query = "solar panel", params: Partial<SearchParams> = {}, key?: string) {
	return searchContext({ query, parsedQuery: parseSearchQuery(query), fetch, timeoutMs: 5_000, ...params }, key);
}

/** The body of the request a search sends. */
async function sent(query: string, params?: Partial<SearchParams>, key?: string) {
	const fetch = reply([page(1)]);
	await run(fetch, query, params, key);
	expect(fetch.calls).toHaveLength(1);
	return fetch.calls[0]!.body;
}

afterEach(() => {
	setSystemTime();
});

describe("context requests", () => {
	it("searches the web index without a key, and sends a given key only as a bearer token", async () => {
		const fetch = reply([page(1)]);
		expect((await run(fetch)).authMode).toBe("keyless");
		expect((await run(fetch, "solar panel", {}, KEY)).authMode).toBe("api_key");
		const [keyless, keyed] = fetch.calls;
		expect(keyless!.url.href).toBe("https://api.context.dev/v1/search");
		expect(keyless!.headers.has("authorization")).toBe(false);
		expect(keyless!.body).toEqual({ query: "solar panel", index: { id: "web" }, limit: 10 });
		expect(keyed!.url.href).toBe("https://api.context.dev/v1/search");
		expect(keyed!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
		expect(keyed!.body).toEqual(keyless!.body);
	});

	it("treats a blank key as none", async () => {
		const fetch = reply([page(1)]);
		await run(fetch, "x", { limit: 50 }, "  ");
		expect(fetch.calls[0]!.headers.has("authorization")).toBe(false);
		expect(fetch.calls[0]!.body.limit).toBe(10);
	});

	it.each([
		[{ limit: 50 }, undefined, 10],
		[{ limit: 50 }, KEY, 50],
		[{ limit: 500 }, KEY, 100],
		[{ limit: 3, numSearchResults: 7.9 }, undefined, 7],
		[{ limit: 0.5 }, undefined, 1],
	])("asks for %j with key %p as limit %d", async (params, key, limit) => {
		expect((await sent("x", params, key)).limit).toBe(limit);
	});

	it("maps sites, dates and language to filters and keeps documented operators in the query", async () => {
		const query =
			'"rate limit" intitle:guide site:stripe.com site:github.com/oven-sh -site:reddit.com -site:x.com/spam after:2026-01-05 before:2026-03-01 lang:en-us';
		expect(await sent(query)).toEqual({
			query: '"rate limit" intitle:guide',
			index: {
				id: "web",
				includeDomains: ["stripe.com", "github.com"],
				excludeDomains: ["reddit.com"],
				languages: ["en"],
				date: { from: "2026-01-05", to: "2026-02-28" },
			},
			limit: 10,
		});
	});

	it("omits a language the index does not know", async () => {
		expect((await sent("solar lang:xx")).index).toEqual({ id: "web" });
	});

	it("turns recency into a start date unless the query sets dates", async () => {
		setSystemTime(new Date("2026-03-10T12:00:00Z"));
		expect((await sent("solar", { recency: "week" })).index.date).toEqual({ from: "2026-03-03" });
		expect((await sent("solar after:2025-01-01", { recency: "week" })).index.date).toEqual({ from: "2025-01-01" });
		expect((await sent("solar before:2025-01-01", { recency: "week" })).index.date).toEqual({ to: "2024-12-31" });
	});

	it("refuses date-only and overlong queries without a request", async () => {
		const fetch = reply([page(1)]);
		expect((await failure(run(fetch, "after:2026-01-01"))).status).toBe(400);
		expect((await failure(run(fetch, "x".repeat(501)))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});
});

describe("context results", () => {
	it("returns sources with their dates and the request id", async () => {
		setSystemTime(new Date("2026-03-15T00:00:00Z"));
		const response = await run(
			reply([
				{
					...page(1),
					title: " HNSW\n explained ",
					published_at: "2026-03-14T00:00:00.000Z",
				},
				{ ...page(2), title: "", description: "" },
			]),
		);
		expect(response).toMatchObject({ provider: "context", requestId: REQUEST_ID });
		expect(response.sources).toEqual([
			{
				title: "HNSW explained",
				url: "https://example.com/1",
				snippet: "About 1",
				publishedDate: "2026-03-14T00:00:00.000Z",
				ageSeconds: 86_400,
			},
			{ title: "https://example.com/2", url: "https://example.com/2" },
		]);
	});

	it("skips unusable and repeated results and keeps to the limit", async () => {
		const pages = Array.from({ length: 5 }, (_, index) => page(index));
		const results = [null, "x", { title: "no url" }, { ...page(9), url: "javascript:alert(1)" }, pages[0], ...pages];
		const { sources } = await run(reply(results), "x", { limit: 3 });
		expect(sources.map(source => source.url)).toEqual([0, 1, 2].map(index => `https://example.com/${index}`));
	});

	it("reports no results as 204 and a malformed reply as 502", async () => {
		expect((await failure(run(reply([])))).status).toBe(204);
		expect((await failure(run(answering(() => Response.json({ results: null }))))).status).toBe(502);
		expect((await failure(run(answering(() => new Response("<html>"))))).status).toBe(502);
	});
});

describe("context failures", () => {
	const refusing = (status: number, body: unknown, headers?: Record<string, string>) =>
		answering(() => Response.json(body, { status, headers }));

	it.each([
		[401, "KEYLESS_OPTION_REQUIRES_KEY", "needs an API key"],
		[401, "KEYLESS_UNAVAILABLE", "needs an API key"],
		[401, "UNAUTHORIZED", "unauthorized"],
		[402, "USAGE_EXCEEDED", "credits exhausted"],
		[403, "INSUFFICIENT_PERMISSIONS", "data:execute"],
		[403, "ZDR_REQUIRED", "forbidden"],
		[429, "KEYLESS_LIMIT_REACHED", "daily keyless limit"],
		[429, "RATE_LIMITED", "retry after 12s"],
	])("names a %d %s and asks only once", async (status, error_code, text) => {
		const fetch = refusing(status, { error_code, message: "quota: insufficient" }, { "Retry-After": "12" });
		const error = await failure(run(fetch, "x", {}, KEY));
		expect(error).toMatchObject({ name: "SearchProviderError", provider: "context", status });
		expect(error.message).toContain(text);
		expect(fetch.calls).toHaveLength(1);
	});

	it("shows a short server message without the key or addresses", async () => {
		const message = `Bad input ${KEY} at https://api.context.dev/v1/search?key=${KEY} ${"x".repeat(280)}${KEY}`;
		for (const status of [400, 408, 500, 503]) {
			const error = await failure(run(refusing(status, { message }), "x", {}, KEY));
			expect(error.status).toBe(status);
			expect(error.message).toContain("Bad input");
			expect(error.message).not.toMatch(/https?:|context-key/);
			expect(error.message.length).toBeLessThan(400);
		}
	});

	it("reports a failed connection without the key or an address", async () => {
		const refused = answering(({ url, headers }) => {
			throw new Error(`Unable to connect to ${url} with ${headers.get("authorization")}`);
		});
		const error = await failure(run(refused, "x", {}, KEY));
		expect(error).toMatchObject({ name: "SearchProviderError", provider: "context" });
		expect(error.message).not.toMatch(/https?:|context-key/);
	});

	it("ends at the timeout and when cancelled", async () => {
		expect((await failure(run(hanging, "x", { timeoutMs: 30 }))).name).toBe("TimeoutError");
		const controller = new AbortController();
		const cancelled = failure(run(hanging, "x", { signal: controller.signal }));
		controller.abort();
		expect((await cancelled).name).toBe("AbortError");
	});
});
