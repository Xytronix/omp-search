/** Context7 library documentation: library IDs, name resolution, passages, limits and failures. */
import { describe, expect, it } from "bun:test";
import { searchContext7 } from "../src/providers/context7";
import type { FetchImpl, SearchParams } from "../src/search/types";
import { answering, type Call, failure, hanging, isKeyless, isOffered, isolate, load } from "./helpers";

isolate();

const KEY = "ctx7sk-key-fake";
const SEARCH = "/api/v2/libs/search";
const CONTEXT = "/api/v2/context";
const ID_QUERY = "/vercel/next.js how do I cache";

const code = (rank: number, fields: Record<string, unknown> = {}) => ({
	codeTitle: `Code ${rank}`,
	codeDescription: `Does ${rank}`,
	codeLanguage: "typescript",
	codeTokens: 10,
	codeId: `https://github.com/vercel/next.js/blob/canary/docs/${rank}.mdx#_snippet_0`,
	pageTitle: "Page",
	codeList: [{ language: "typescript", code: `run(${rank});\n` }],
	rank,
	...fields,
});

const info = (rank: number, fields: Record<string, unknown> = {}) => ({
	pageId: `https://nextjs.org/docs/${rank}`,
	breadcrumb: `Docs > ${rank}`,
	content: `Text ${rank}`,
	contentTokens: 10,
	rank,
	...fields,
});

const docs = (fields: Record<string, unknown> = {}) => ({
	libraryId: "/vercel/next.js",
	codeSnippets: [code(1)],
	infoSnippets: [],
	...fields,
});

const libraries = (...ids: string[]) => ({ results: ids.map(id => ({ id, title: id })), searchFilterApplied: false });

/** Answers the library search and the documentation request each with their own body. */
const serving = (context: unknown = docs(), search: unknown = libraries("/vercel/next.js", "/other/next")) =>
	answering(({ url }) => Response.json(url.pathname === SEARCH ? search : context));

const refusing = (status: number, body: unknown, headers?: Record<string, string>) =>
	answering(() => Response.json(body, { status, headers }));

function run(fetch: FetchImpl, query = ID_QUERY, params: Partial<SearchParams> = {}) {
	return searchContext7({ query, fetch, timeoutMs: 5_000, ...params }, KEY);
}

const sent = ({ url }: Call) => [url.pathname, Object.fromEntries(url.searchParams)];

describe("context7 registration", () => {
	it("needs its key, read from CONTEXT7_API_KEY, and replaces the old provider", async () => {
		const { engines } = load();
		expect(engines.has("context")).toBe(false);
		expect(engines.get("context7")).toMatchObject({ label: "Context7", credentials: { env: "CONTEXT7_API_KEY" } });
		expect(await isOffered("context7")).toBe(false);
		expect(await isOffered("context7", { context7: KEY })).toBe(true);
		expect(isKeyless("context7", { context7: KEY })).toBe(false);
	});
});

describe("context7 requests", () => {
	it.each([
		"/vercel/next.js",
		"/vercel/next.js/v16.2.9",
		"/vercel/next.js@v16.2.9",
		"/websites/uploadcare",
	])("asks %s directly and sends the key only as a bearer token", async libraryId => {
		const fetch = serving();
		await run(fetch, `${libraryId}  what does --watch do?`);
		expect(fetch.calls.map(sent)).toEqual([
			[CONTEXT, { libraryId, query: "what does --watch do?", type: "json" }],
		]);
		const [{ url, headers }] = fetch.calls as [Call];
		expect(url.origin).toBe("https://context7.com");
		expect(url.href).not.toContain(KEY);
		expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
	});

	it.each([
		["Next.js 15 how do I cache", "Next.js", "Next.js 15 how do I cache"],
		["react: manage state", "react", "react manage state"],
		['"Ruby on Rails" add a migration', "Ruby on Rails", "Ruby on Rails add a migration"],
	])("resolves the library of %p, then asks the best match", async (query, libraryName, question) => {
		const fetch = serving(docs(), libraries("/best/match", "/second/match"));
		expect((await run(fetch, query)).usage).toEqual({ searchRequests: 2 });
		expect(fetch.calls.map(sent)).toEqual([
			[SEARCH, { libraryName, query: question }],
			[CONTEXT, { libraryId: "/best/match", query: question, type: "json" }],
		]);
		expect(fetch.calls.map(({ headers }) => headers.get("authorization"))).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
	});

	it.each([
		"",
		"react",
		"/vercel/next.js",
		"/vercel how do I cache",
		"/vercel/next.js/v16/extra how do I cache",
		`/vercel/next.js ${"x".repeat(501)}`,
		`react ${"x".repeat(495)}`,
	])("refuses %p without a request", async query => {
		const fetch = serving();
		expect((await failure(run(fetch, query))).status).toBe(400);
		expect(fetch.calls).toEqual([]);
	});

	it("refuses a blank key without a request", async () => {
		const fetch = serving();
		expect((await failure(searchContext7({ query: ID_QUERY, fetch }, "  "))).status).toBe(401);
		expect(fetch.calls).toEqual([]);
	});
});

describe("context7 results", () => {
	it("gives code and text in rank order with their pages", async () => {
		const response = await run(serving(docs({ codeSnippets: [code(2)], infoSnippets: [info(3), info(1)] })));
		expect(response).toEqual({
			provider: "context7",
			answer: [
				"Library: /vercel/next.js",
				"### Docs > 1\nSource: https://nextjs.org/docs/1\n\nText 1",
				"### Code 2\nSource: https://github.com/vercel/next.js/blob/canary/docs/2.mdx#_snippet_0\n\nDoes 2\n\n```typescript\nrun(2);\n```",
				"### Docs > 3\nSource: https://nextjs.org/docs/3\n\nText 3",
			].join("\n\n"),
			sources: [
				{ title: "Docs > 1", url: "https://nextjs.org/docs/1", snippet: "Text 1" },
				{
					title: "Code 2",
					url: "https://github.com/vercel/next.js/blob/canary/docs/2.mdx#_snippet_0",
					snippet: "Does 2",
				},
				{ title: "Docs > 3", url: "https://nextjs.org/docs/3", snippet: "Text 3" },
			],
			usage: { searchRequests: 1 },
			authMode: "api_key",
		});
	});

	it.each([
		[{}, 10],
		[{ limit: 3 }, 3],
		[{ limit: 3, numSearchResults: 7.9 }, 7],
		[{ limit: 500 }, 50],
	])("keeps to the limit of %j", async (params, count) => {
		const infoSnippets = Array.from({ length: 60 }, (_, index) => info(index + 1));
		const { sources, answer } = await run(serving(docs({ codeSnippets: [], infoSnippets })), ID_QUERY, params);
		expect(sources).toHaveLength(count);
		expect(answer!.match(/^### /gm)).toHaveLength(count);
	});

	it("limits the length of the documentation", async () => {
		const long = (rank: number, length: number) => info(rank, { content: "x".repeat(length) });
		const several = await run(serving(docs({ codeSnippets: [], infoSnippets: [1, 2, 3].map(rank => long(rank, 20_000)) })));
		expect(several.sources).toHaveLength(2);
		const single = await run(serving(docs({ codeSnippets: [], infoSnippets: [long(1, 90_000), info(2)] })));
		expect(single.sources).toHaveLength(1);
		expect(single.answer!.length).toBeLessThan(51_000);
	});

	it("skips unusable passages and links the library's page when no passage has one", async () => {
		const response = await run(
			serving(
				docs({
					codeSnippets: [null, "x", code(1, { codeDescription: "", codeList: [] })],
					infoSnippets: [info(2, { content: " " }), info(3, { pageId: "javascript:alert(1)" })],
				}),
			),
		);
		expect(response.answer).toBe("Library: /vercel/next.js\n\n### Docs > 3\n\nText 3");
		expect(response.sources).toEqual([{ title: "/vercel/next.js", url: "https://context7.com/vercel/next.js" }]);
	});

	it("keeps code that contains a fence in one block", async () => {
		const codeList = [{ language: "md", code: "```js\na\n```" }];
		const { answer } = await run(serving(docs({ codeSnippets: [code(1, { codeList })] })));
		expect(answer).toContain("````md\n```js\na\n```\n````");
	});

	it.each([
		[{ requested: "v15.0.0", served: "v15.1.11", status: "unverified" }, "v15.0.0 was requested; this is the documentation for v15.1.11."],
		[{ requested: "v9", served: null, status: "unverified" }, "v9 was requested; this is the library's current documentation."],
		[
			{ requested: "v15", served: null, currentVersion: "v16.5.1", noMatchIn: "v15.1.11", status: "unverified" },
			"v15.1.11 has no match for this question; this is the documentation for v16.5.1.",
		],
	])("says when another version is served: %j", async (version, note) => {
		expect((await run(serving(docs({ version })))).answer).toContain(`Library: /vercel/next.js\nVersion note: ${note}\n`);
	});

	it("adds no note for a verified version and names the library a moved one became", async () => {
		const version = { requested: "15", served: "v15.1.8", status: "verified" };
		const { answer } = await run(serving(docs({ libraryId: "/new/home", version })));
		expect(answer).toStartWith("Library: /new/home\n\n###");
	});

	it("reports no library and no documentation as 204", async () => {
		expect((await failure(run(serving(docs(), libraries()), "react state"))).status).toBe(204);
		expect((await failure(run(serving(docs({ codeSnippets: [] }))))).status).toBe(204);
		for (const error of ["no_libraries_found", "no_relevant_snippets", "no_snippets_found"]) {
			expect((await failure(run(refusing(404, { error, message: "None" })))).status).toBe(204);
		}
	});

	it("reports a malformed reply as 502", async () => {
		expect((await failure(run(serving({ codeSnippets: [] })))).status).toBe(502);
		expect((await failure(run(answering(() => new Response("<html>"))))).status).toBe(502);
		for (const search of [{ results: null }, { results: [{ id: "not-an-id" }] }]) {
			expect((await failure(run(serving(docs(), search), "react state"))).status).toBe(502);
		}
	});
});

describe("context7 failures", () => {
	it.each([
		[202, 503, "library_not_finalized", "still processing"],
		[301, 301, "library_redirected", "moved to /new/home"],
		[401, 401, "invalid_api_key", "unauthorized"],
		[402, 402, "spending_limit_exceeded", "spending limit"],
		[403, 403, "access_denied", "does not allow this library"],
		[403, 403, "api_keys_disabled", "does not accept this API key"],
		[403, 403, "forbidden", "forbidden"],
		[404, 404, "version_not_found", "quota: v2.0.0"],
		[429, 429, "rate_limit_exceeded", "retry after 12s"],
	])("names a %d as %d %s and asks only once", async (upstream, status, code, text) => {
		const body = { error: code, message: "quota: v2.0.0", redirectUrl: "/new/home" };
		const fetch = refusing(upstream, body, { "Retry-After": "12" });
		const error = await failure(run(fetch));
		expect(error).toMatchObject({ name: "SearchProviderError", provider: "context7", status });
		expect(error.message).toContain(text);
		expect(fetch.calls).toHaveLength(1);
	});

	it("does not ask for documentation when the library search fails", async () => {
		const fetch = refusing(503, { error: "search_failed", message: "Search failed" });
		expect((await failure(run(fetch, "react state"))).status).toBe(503);
		expect(fetch.calls.map(({ url }) => url.pathname)).toEqual([SEARCH]);
	});

	it("shows a short server message without the key or addresses", async () => {
		const message = `Bad input ${KEY} at https://context7.com/api/v2/context?key=${KEY} ${"x".repeat(280)}${KEY}`;
		for (const status of [400, 422, 500, 503]) {
			const error = await failure(run(refusing(status, { error: "x", message })));
			expect(error.status).toBe(status);
			expect(error.message).toContain("Bad input");
			expect(error.message).not.toMatch(/https?:|ctx7sk/);
			expect(error.message.length).toBeLessThan(400);
		}
	});

	it("reports a failed connection without the key or an address", async () => {
		const refused = answering(({ url, headers }) => {
			throw new Error(`Unable to connect to ${url} with ${headers.get("authorization")}`);
		});
		const error = await failure(run(refused));
		expect(error).toMatchObject({ name: "SearchProviderError", provider: "context7" });
		expect(error.message).not.toMatch(/https?:|ctx7sk/);
	});

	it("refuses an oversized reply", async () => {
		const error = await failure(run(answering(() => new Response("x".repeat(2 * 1024 * 1024 + 1)))));
		expect(error.message).toContain("Context7 API response exceeded 2 MiB");
	});

	it("ends at one timeout for both requests and when cancelled", async () => {
		expect((await failure(run(hanging, ID_QUERY, { timeoutMs: 30 }))).name).toBe("TimeoutError");
		const slowDocs: FetchImpl = (input, init) =>
			String(input).includes(SEARCH)
				? Promise.resolve(Response.json(libraries("/vercel/next.js")))
				: hanging(input, init);
		expect((await failure(run(slowDocs, "react state", { timeoutMs: 30 }))).name).toBe("TimeoutError");
		const controller = new AbortController();
		const cancelled = failure(run(hanging, ID_QUERY, { signal: controller.signal }));
		controller.abort();
		expect((await cancelled).name).toBe("AbortError");
	});
});
