import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as http from "../src/providers/papers/http";
import { publishersSources } from "../src/providers/papers/publishers";
import type { PaperQuery, PaperSource, SourceContext } from "../src/providers/papers/types";
import type { FetchImpl } from "../src/search/types";
import { answering, failure } from "./helpers";

const KEY = "base-test+key";
const KEYS: ReadonlySet<string> = new Set(["base"]);

function source(id: string): PaperSource {
	return publishersSources.find(entry => entry.id === id)!;
}

function query(fields: Partial<PaperQuery> = {}): PaperQuery {
	return { text: "graph learning", limit: 5, ...fields };
}

function context(fetch: FetchImpl, fields: Partial<SourceContext> = {}): SourceContext {
	return { fetch, signal: new AbortController().signal, ...fields };
}

// Slots are recorded instead of waited for, so no test depends on the clock.
let slots: Mock<typeof http.waitForPaperSlot>;
const savedOptIn = process.env.BASE_NONCOMMERCIAL;
beforeEach(() => {
	slots = spyOn(http, "waitForPaperSlot").mockResolvedValue(undefined);
	process.env.BASE_NONCOMMERCIAL = "1";
});
afterEach(() => {
	slots.mockRestore();
	if (savedOptIn === undefined) delete process.env.BASE_NONCOMMERCIAL;
	else process.env.BASE_NONCOMMERCIAL = savedOptIn;
});

const crossrefItem = (doi: string, title = "A paper") => ({
	DOI: doi,
	title: [title],
	author: [{ given: "Ada", family: "Lovelace" }],
	issued: { "date-parts": [[2024, 3]] },
	"is-referenced-by-count": 7,
	URL: `https://doi.org/${doi}`,
	"container-title": [],
});

describe("publisher slices of Crossref", () => {
	const cases = [
		{ id: "ssrn", prefix: "10.2139", own: "10.2139/ssrn.6511199", foreign: "10.2139/other.1" },
		{ id: "ieee", prefix: "10.1109", own: "10.1109/CVPR.2016.90", foreign: "10.23919/acc.2020.1" },
		{ id: "acm", prefix: "10.1145", own: "10.1145/3366423.3380306", foreign: "10.5555/3295222.3295349" },
	];

	for (const { id, prefix, own, foreign } of cases) {
		it(`${id} asks Crossref for its prefix and drops every other DOI`, async () => {
			const fetch = answering(() =>
				Response.json({ message: { items: [crossrefItem(foreign), crossrefItem(own, "Kept")] } }),
			);
			const papers = await source(id).search(query({ after: "2024-01-01", before: "2025-01-01" }), context(fetch));
			expect(papers.map(paper => paper.doi)).toEqual([own.toLowerCase()]);
			expect(papers[0]).toMatchObject({ title: "Kept", authors: ["Ada Lovelace"], published: "2024-03", citations: 7 });
			const { url } = fetch.calls[0]!;
			expect(url.origin + url.pathname).toBe("https://api.crossref.org/works");
			expect(url.searchParams.get("filter")?.split(",").sort()).toEqual([
				"from-pub-date:2024-01-01",
				`prefix:${prefix}`,
				"until-pub-date:2024-12-31",
			]);
			expect(source(id).label).toContain("via Crossref");
		});

		it(`${id} looks up its own DOIs and refuses foreign ones`, async () => {
			const doi = own.toLowerCase();
			const fetch = answering(() => Response.json({ message: crossrefItem(own) }));
			expect(source(id).unsupported(query({ doi }))).toBeUndefined();
			expect(source(id).unsupported(query({ doi: foreign }))).toBeDefined();
			expect((await source(id).search(query({ doi }), context(fetch))).map(paper => paper.doi)).toEqual([doi]);
			expect(decodeURIComponent(fetch.calls[0]!.url.pathname)).toBe(`/works/${doi}`);
		});
	}

	it("rejects a lookup answered with a different work", async () => {
		const fetch = answering(() => Response.json({ message: crossrefItem("10.1145/2") }));
		expect(await source("acm").search(query({ doi: "10.1145/1" }), context(fetch))).toEqual([]);
	});

	it("treats an unknown DOI as no result", async () => {
		const fetch = answering(() => new Response("Resource not found.", { status: 404 }));
		expect(await source("acm").search(query({ doi: "10.1145/1" }), context(fetch))).toEqual([]);
	});

	it("shares one pool, spaced by request type and contact address", async () => {
		const fetch = answering(({ url }) =>
			Response.json({ message: url.pathname === "/works" ? { items: [] } : crossrefItem("10.1145/1") }),
		);
		const email = "person@example.org";
		await source("ssrn").search(query(), context(fetch));
		await source("ieee").search(query(), context(fetch, { email }));
		await source("acm").search(query({ doi: "10.1145/1" }), context(fetch));
		await source("acm").search(query({ doi: "10.1145/1" }), context(fetch, { email }));
		expect(slots.mock.calls.map(([pool, interval]) => [pool, interval])).toEqual([
			["crossref", 1_000],
			["crossref", 334],
			["crossref", 200],
			["crossref", 100],
		]);
	});

	it("reports a rate limit whose wait is too long", async () => {
		const fetch = answering(() => new Response("slow down", { status: 429, headers: { "Retry-After": "60" } }));
		const error = await failure(source("ieee").search(query(), context(fetch)));
		expect(error.status).toBe(429);
		expect(fetch.calls).toHaveLength(1);
	});

	it("refuses citation hops", () => {
		for (const { id } of cases) {
			expect(source(id).unsupported(query({ cites: { doi: "10.1145/1" } }))).toBe("no citation hops");
			expect(source(id).unsupported(query({ refs: { doi: "10.1145/1" } }))).toBe("no citation hops");
		}
	});
});

describe("BASE", () => {
	// Field names, types and values follow the example record in the BASE Interface Guide.
	const record = {
		dctitle: "10 years BASE: A contribution to the worldwide development of repositories",
		dccreator: ["Pieper, Dirk", "Summann, Friedrich"],
		dcdate: "2014",
		dcyear: 2014,
		dcdoi: ["10.1234/BASE.1"],
		dclink: "https://pub.uni-bielefeld.de/record/2710028",
		dcoa: 1,
	};
	const answer = (...docs: object[]) => Response.json({ response: { numFound: docs.length, start: 0, docs } });

	it("needs the non-commercial opt-in and an approved key", async () => {
		const base = source("base");
		expect(base.unsupported(query(), KEYS)).toBeUndefined();
		expect(base.unsupported(query(), new Set())).toContain("API key");
		for (const value of ["true", "0", ""]) {
			process.env.BASE_NONCOMMERCIAL = value;
			expect(base.unsupported(query(), KEYS)).toContain("BASE_NONCOMMERCIAL=1");
		}
		const fetch = answering(() => answer(record));
		expect((await failure(base.search(query(), context(fetch)))).status).toBe(401);
		expect(fetch.calls).toEqual([]);
	});

	it("sends the documented parameters and maps a record", async () => {
		const calls: { url: URL; init?: RequestInit }[] = [];
		const fetch: FetchImpl = async (input, init) => {
			calls.push({ url: new URL(String(input)), init });
			return answer(record);
		};
		const papers = await source("base").search(
			query({ text: 'title:repositories* AND "open access" (growth)', after: "2013-06-01", before: "2015-01-01" }),
			context(fetch, { apiKey: KEY }),
		);
		expect(papers).toEqual([
			{
				title: record.dctitle,
				doi: "10.1234/base.1",
				arxiv: undefined,
				url: record.dclink,
				oaUrl: record.dclink,
				abstract: undefined,
				authors: record.dccreator,
				published: "2014",
			},
		]);
		const { url, init } = calls[0]!;
		expect(url.origin + url.pathname).toBe("https://api.base-search.net/cgi-bin/BaseHttpSearchInterface.fcgi");
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			func: "PerformSearch",
			format: "json",
			hits: "5",
			apikey: KEY,
			query: 'title repositories "open access" growth dcyear:[2013 TO 2014]',
		});
		expect(init?.redirect).toBe("error");
		expect(slots.mock.calls.map(([pool, interval]) => [pool, interval])).toEqual([["base", 1_000]]);
	});

	it("drops records whose exact date is outside the bounds and keeps year-only ones", async () => {
		const dated = (dcdate: string) => ({ ...record, dcdate });
		const fetch = answering(() =>
			answer(...["2014-05-31", "2014-06-01", "2014-06", "2014", "2014-09-01T00:00:00Z", "2014-08-31"].map(dated)),
		);
		const papers = await source("base").search(
			query({ after: "2014-06-01", before: "2014-09-01" }),
			context(fetch, { apiKey: KEY }),
		);
		expect(papers.map(paper => paper.published)).toEqual(["2014-06-01", "2014-06", "2014", "2014-08-31"]);
	});

	it("keeps only exact matches of a DOI lookup, wherever the DOI is listed", async () => {
		const doi = "10.1234/base.1";
		const fetch = answering(() =>
			answer({ ...record, dcdoi: ["10.9999/x", "https://doi.org/10.1234/BASE.1"] }, { ...record, dcdoi: "10.1234/base.10" }),
		);
		const papers = await source("base").search(query({ text: "", doi }), context(fetch, { apiKey: KEY }));
		expect(papers.map(paper => paper.doi)).toEqual([doi]);
		expect(fetch.calls[0]!.url.searchParams.get("query")).toBe(`dcdoi:"${doi}"`);
	});

	it("refuses queries the interface cannot take", () => {
		const base = source("base");
		expect(base.unsupported(query({ cites: { doi: "10.1/x" } }), KEYS)).toBe("no citation hops");
		expect(base.unsupported(query({ text: '(*) "" !' }), KEYS)).toBe("no searchable keywords");
		expect(base.unsupported(query({ text: "a".repeat(1_001) }), KEYS)).toContain("1000 characters");
	});

	it("reads errors reported inside a 200 answer", async () => {
		const run = (body: object) =>
			source("base").search(query(), context(answering(() => Response.json(body)), { apiKey: KEY }));
		expect(await run({ error: "No results found!" })).toEqual([]);
		const denied = await failure(run({ error: "Access denied for IP address 203.0.113.9 and user agent xyz." }));
		expect(denied.status).toBe(403);
		expect(denied.message).not.toContain("203.0.113.9");
		const down = await failure(run({ error: "The system is currently unavailable due to system maintenance." }));
		expect(down.status).toBe(503);
		expect((await failure(run({ unexpected: true }))).status).toBe(502);
	});

	it("never repeats any part of the key in a failure", async () => {
		// The padding puts the shared 200-character cut inside the key.
		const replies = [
			() => new Response(`Bad request: ${KEY}`, { status: 400 }),
			() => new Response(`${"x".repeat(190)}${KEY}`, { status: 400 }),
			() => Response.json({ error: `Invalid key ${KEY}` }),
		];
		for (const reply of replies) {
			const error = await failure(source("base").search(query(), context(answering(reply), { apiKey: KEY })));
			expect(error.status).toBeGreaterThanOrEqual(400);
			expect(error.message).not.toContain(KEY.slice(0, 6));
		}
	});

	it("leaves a rejected key's status visible to the credential layer", async () => {
		const fetch = answering(() => new Response("Access denied for IP address 203.0.113.9", { status: 403 }));
		const error = await failure(source("base").search(query(), context(fetch, { apiKey: KEY })));
		expect(error.status).toBe(403);
		expect(error.message).not.toContain("203.0.113.9");
	});
});
