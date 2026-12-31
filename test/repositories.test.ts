import { afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import * as http from "../src/providers/papers/http";
import { repositoriesSources, resetOpenAireAllowanceForTests } from "../src/providers/papers/repositories";
import type { PaperQuery, PaperSource, SourceContext } from "../src/providers/papers/types";
import type { FetchImpl } from "../src/search/types";
import { answering, type Call, failure } from "./helpers";

const KEY = "repository-key-fake";
const DOI = "10.1234/one";

function source(id: string): PaperSource {
	return repositoriesSources.find(entry => entry.id === id)!;
}

function query(fields: Partial<PaperQuery> = {}): PaperQuery {
	return { text: "graph learning", limit: 5, ...fields };
}

function context(fetch: FetchImpl, fields: Partial<SourceContext> = {}): SourceContext {
	return { fetch, signal: new AbortController().signal, ...fields };
}

// Slots are recorded instead of waited for, so no test depends on the clock.
let slots: Mock<typeof http.waitForPaperSlot>;
beforeEach(() => {
	slots = spyOn(http, "waitForPaperSlot").mockResolvedValue(undefined);
	resetOpenAireAllowanceForTests();
});
afterEach(() => {
	slots.mockRestore();
	setSystemTime();
});

const zenodoRecord = {
	id: 21824308,
	doi: "10.5281/zenodo.21824308",
	conceptdoi: "10.5281/zenodo.21824307",
	metadata: {
		title: "Small Biplanar Graphs Are 9-Colorable",
		publication_date: "2026-08-06",
		description: "<p>The Earth&ndash;Moon problem &amp; graphs.</p>",
		access_right: "open",
		creators: [{ name: "Doria, Alessio", affiliation: null }],
		journal: { title: "Graph Letters" },
		resource_type: { title: "Preprint", type: "publication", subtype: "preprint" },
		relations: { version: [{ index: 0, is_last: true }] },
	},
	links: { self_html: "https://zenodo.org/records/21824308" },
	files: [
		{ key: "code.zip", links: { self: "https://zenodo.org/api/records/21824308/files/code.zip/content" } },
		{ key: "Paper.PDF", links: { self: "https://zenodo.org/api/records/21824308/files/Paper.PDF/content" } },
	],
};

const openAireProduct = {
	id: "doi_dedup___::80f29c8c8ba18c46c88a285b7e739dc3",
	type: "publication",
	mainTitle: "The fall of the innovation empire",
	authors: [{ fullName: "E. Richard Gold", rank: 1 }],
	publicationDate: "2021-06-01",
	publisher: "Elsevier BV",
	descriptions: ["International audience", "<jats:p>Open science partnerships reverse declining efficiency.</jats:p>"],
	container: { name: "Research Policy" },
	pids: [
		{ scheme: "doi", value: "10.48550/arXiv.2101.00001" },
		{ scheme: "doi", value: "10.1016/J.RESPOL.2021.104226" },
	],
	indicators: { citationImpact: { citationCount: 42.0 } },
	instances: [
		{ accessRight: { code: "c_16ec", label: "RESTRICTED" }, urls: ["https://publisher.example/closed.pdf"] },
		{ accessRight: { code: "c_abf2", label: "OPEN" }, urls: ["https://repo.example/item/1", "https://repo.example/item/1.pdf"] },
	],
};

const doajArticle = {
	id: "0a1b2c",
	bibjson: {
		title: "Food insecurity dynamics",
		abstract: "A synthetic panel approach.",
		year: "2024",
		month: "3",
		author: [{ name: "A. Author", affiliations: ["Somewhere"] }],
		identifier: [
			{ type: "eissn", id: "2590-2911" },
			{ type: "doi", id: DOI },
		],
		journal: { title: "Social Sciences Open" },
		link: [{ type: "fulltext", url: "https://journal.example/article/1", content_type: "text/html" }],
	},
};

const halDocument = {
	halId_s: "hal-04672891",
	uri_s: "https://hal.science/hal-04672891v1",
	title_s: ["Climate learning scenarios", "Scénarios"],
	abstract_s: ["Economic decision analysis."],
	authFullName_s: ["Vanessa Völz", "Jochen Hinkel"],
	doiId_s: "10.1016/j.crm.2023.100512",
	producedDate_s: "2023-05",
	journalTitle_s: "Climate Risk Management",
	openAccess_bool: true,
	fileMain_s: "https://hal.science/hal-04672891/document",
};

/** Each index's envelope around `records`. */
const envelopes: Record<string, (records: unknown[]) => unknown> = {
	zenodo: hits => ({ hits: { hits, total: hits.length } }),
	openaire: results => ({ header: { numFound: results.length }, results }),
	doaj: results => ({ total: results.length, results }),
	hal: docs => ({ response: { numFound: docs.length, start: 0, docs } }),
};

function replying(id: string, ...records: unknown[]) {
	return answering(() => Response.json(envelopes[id]!(records)));
}

const doajSearch = (call: Call) => decodeURIComponent(call.url.pathname.replace("/api/v4/search/articles/", ""));

describe("every repository index", () => {
	const ids = ["zenodo", "openaire", "doaj", "hal"];

	it("is exported once, in order, with keys only where the index takes one", () => {
		expect(repositoriesSources.map(entry => [entry.id as string, entry.keyProvider])).toEqual([
			["zenodo", "zenodo"],
			["openaire", "openaire"],
			["doaj", undefined],
			["hal", undefined],
		]);
	});

	for (const id of ids) {
		it(`${id} refuses queries it cannot answer`, () => {
			const { unsupported } = source(id);
			expect(unsupported(query({ text: "", cites: { doi: DOI } }))).toContain("citation");
			expect(unsupported(query({ text: "", refs: { doi: DOI } }))).toContain("citation");
			expect(unsupported(query({ text: '"*" AND ( ?' }))).toContain("keywords");
			expect(unsupported(query({ after: "2024-02-31" }))).toContain("2024-02-31");
			expect(unsupported(query({ after: "2024-05-01", before: "2024-05-01" }))).toContain("empty");
			expect(unsupported(query({ after: "2024-02-29", before: "2024-03-01" }))).toBeUndefined();
			expect(unsupported(query({ text: "", doi: DOI }))).toBeUndefined();
		});

		it(`${id} tells no results from an answer it cannot read`, async () => {
			expect(await source(id).search(query(), context(replying(id)))).toEqual([]);
			const error = await failure(source(id).search(query(), context(answering(() => Response.json({ status: "ok" })))));
			expect(error.status).toBe(502);
		});

		it(`${id} reports a long rate limit without retrying`, async () => {
			const fetch = answering(() => Response.json({ message: "slow down" }, { status: 429, headers: { "Retry-After": "60" } }));
			const error = await failure(source(id).search(query(), context(fetch)));
			expect(error.status).toBe(429);
			expect(fetch.calls).toHaveLength(1);
		});

		it(`${id} takes a slot for a retry too, and never follows redirects`, async () => {
			const redirects: unknown[] = [];
			const fetch: FetchImpl = async (_input, init) => {
				redirects.push(init?.redirect);
				return redirects.length === 1
					? Response.json({}, { status: 429, headers: { "Retry-After": "0" } })
					: Response.json(envelopes[id]!([]));
			};
			await source(id).search(query(), context(fetch));
			expect(redirects).toEqual(["error", "error"]);
			expect(slots).toHaveBeenCalledTimes(2);
		});

		it(`${id} sends nothing when aborted while waiting for its slot`, async () => {
			const controller = new AbortController();
			slots.mockImplementation(async (_pool, _interval, signal) => {
				controller.abort();
				signal.throwIfAborted();
			});
			const fetch = replying(id);
			await failure(source(id).search(query(), context(fetch, { signal: controller.signal })));
			expect(fetch.calls).toEqual([]);
		});
	}

	it("sends a key only as a bearer header, and only to the index it belongs to", async () => {
		for (const id of ids) {
			const fetch = replying(id);
			await source(id).search(query(), context(fetch, { apiKey: KEY }));
			await source(id).search(query(), context(fetch));
			const keyed = source(id).keyProvider !== undefined;
			expect(fetch.calls.map(call => call.headers.get("authorization"))).toEqual([keyed ? `Bearer ${KEY}` : null, null]);
			expect(fetch.calls[0]!.url.href).not.toContain(KEY);
		}
	});

	it("reports a refused key instead of falling back to the anonymous tier", async () => {
		for (const id of ["zenodo", "openaire"]) {
			const fetch = answering(() => Response.json({ message: "bad token" }, { status: 401 }));
			const error = await failure(source(id).search(query(), context(fetch, { apiKey: KEY })));
			expect(error.status).toBe(401);
			expect(error.message).not.toContain(KEY);
			expect(fetch.calls).toHaveLength(1);
		}
	});
});

describe("Zenodo", () => {
	it("requires every term, publications only, within the dates", async () => {
		const fetch = replying("zenodo", zenodoRecord);
		const papers = await source("zenodo").search(
			query({ text: 'title:graph OR "open science" (C++)', after: "2024-01-01", before: "2025-01-01" }),
			context(fetch),
		);
		const { url } = fetch.calls[0]!;
		expect(url.origin + url.pathname).toBe("https://zenodo.org/api/records");
		expect(url.searchParams.get("q")).toBe(
			'title AND graph AND "open science" AND C AND resource_type.type:publication AND metadata.publication_date:[2024-01-01 TO 2025-01-01}',
		);
		expect(papers).toEqual([
			{
				title: "Small Biplanar Graphs Are 9-Colorable",
				doi: "10.5281/zenodo.21824308",
				arxiv: undefined,
				url: "https://zenodo.org/records/21824308",
				pdfUrl: "https://zenodo.org/api/records/21824308/files/Paper.PDF/content",
				oaUrl: "https://zenodo.org/records/21824308",
				abstract: "The Earth&ndash;Moon problem & graphs.",
				authors: ["Doria, Alessio"],
				venue: "Graph Letters",
				published: "2026-08-06",
			},
		]);
	});

	it("leaves one-sided date ranges open", async () => {
		const fetch = replying("zenodo");
		await source("zenodo").search(query({ after: "2024-01-01" }), context(fetch));
		await source("zenodo").search(query({ before: "2024-01-01" }), context(fetch));
		expect(fetch.calls.map(call => call.url.searchParams.get("q")!.split("publication_date:")[1])).toEqual([
			"[2024-01-01 TO *]",
			"[* TO 2024-01-01}",
		]);
	});

	it("stays within the page size of its tier and one 30-a-minute pool", async () => {
		const fetch = replying("zenodo");
		await source("zenodo").search(query({ limit: 40 }), context(fetch));
		await source("zenodo").search(query({ limit: 40 }), context(fetch, { apiKey: KEY }));
		expect(fetch.calls.map(call => call.url.searchParams.get("size"))).toEqual(["25", "40"]);
		expect(slots.mock.calls.map(call => call.slice(0, 2))).toEqual([
			["zenodo", 2_000],
			["zenodo", 2_000],
		]);
	});

	it("links no file of a record that is not open", async () => {
		const closed = { ...zenodoRecord, metadata: { ...zenodoRecord.metadata, access_right: "embargoed" } };
		const [paper] = await source("zenodo").search(query(), context(replying("zenodo", closed)));
		expect(paper).toMatchObject({ pdfUrl: undefined, oaUrl: undefined, url: "https://zenodo.org/records/21824308" });
	});

	it("resolves a version DOI exactly and a concept DOI to the latest version", async () => {
		const old = {
			...zenodoRecord,
			id: 1,
			doi: "10.5281/zenodo.1",
			metadata: { ...zenodoRecord.metadata, title: "First version", relations: { version: [{ index: 0, is_last: false }] } },
		};
		const fetch = replying("zenodo", old, zenodoRecord);
		const lookup = async (doi: string) =>
			(await source("zenodo").search(query({ text: "", doi }), context(fetch))).map(paper => [paper.doi, paper.title]);
		expect(await lookup("10.5281/zenodo.1")).toEqual([["10.5281/zenodo.1", "First version"]]);
		expect(await lookup("10.5281/zenodo.21824307")).toEqual([["10.5281/zenodo.21824307", zenodoRecord.metadata.title]]);
		expect(await lookup("10.5281/zenodo.999")).toEqual([]);
		expect(fetch.calls[0]!.url.searchParams.get("all_versions")).toBe("true");
		expect(fetch.calls[0]!.url.searchParams.get("q")).toBe('doi:"10.5281/zenodo.1" OR conceptdoi:"10.5281/zenodo.1"');
	});
});

describe("OpenAIRE", () => {
	it("maps a merged record, linking only its open copies", async () => {
		const fetch = replying("openaire", openAireProduct);
		const [paper] = await source("openaire").search(
			query({ text: '"open science" AND policy', after: "2021-01-01", before: "2022-01-01" }),
			context(fetch),
		);
		expect(Object.fromEntries(fetch.calls[0]!.url.searchParams)).toEqual({
			pageSize: "5",
			search: '"open science" policy',
			type: "publication",
			fromPublicationDate: "2021-01-01",
			toPublicationDate: "2021-12-31",
		});
		expect(paper).toMatchObject({
			doi: "10.1016/j.respol.2021.104226",
			arxiv: "2101.00001",
			pdfUrl: "https://repo.example/item/1.pdf",
			oaUrl: "https://repo.example/item/1",
			abstract: "Open science partnerships reverse declining efficiency.",
			authors: ["E. Richard Gold"],
			venue: "Research Policy",
			published: "2021-06-01",
			citations: 42,
		});
	});

	it("names the source and its license on every result", () => {
		expect(source("openaire").label).toContain("OpenAIRE Graph");
		expect(source("openaire").label).toContain("CC BY");
	});

	it("quotes a DOI and drops records that do not carry it", async () => {
		const doi = "10.1061/(asce)me.1943-5479.0001063";
		const wanted = { mainTitle: "Wanted", pids: [{ scheme: "doi", value: doi.toUpperCase() }] };
		const fetch = replying("openaire", openAireProduct, wanted);
		const papers = await source("openaire").search(query({ text: "", doi }), context(fetch));
		expect(papers.map(paper => [paper.title, paper.doi])).toEqual([["Wanted", doi]]);
		expect(fetch.calls[0]!.url.searchParams.get("pid")).toBe(`"${doi}"`);
		expect(fetch.calls[0]!.url.searchParams.has("type")).toBe(false);
	});

	it("falls back to the record page and rejects links that are not http", async () => {
		const product = {
			id: "od______2659::ab",
			mainTitle: "No links",
			instances: [{ accessRight: { code: "c_abf2" }, urls: ["javascript:alert(1)", "not a url"] }],
		};
		const [paper] = await source("openaire").search(query(), context(replying("openaire", product)));
		expect(paper).toMatchObject({
			url: "https://explore.openaire.eu/search/publication?articleId=od______2659%3A%3Aab",
			pdfUrl: undefined,
			oaUrl: undefined,
		});
	});

	it("stops at 60 anonymous requests an hour, while a token has its own pool", async () => {
		const start = Date.parse("2026-12-01T00:00:00Z");
		setSystemTime(new Date(start));
		const fetch = replying("openaire");
		for (let sent = 0; sent < 60; sent++) await source("openaire").search(query(), context(fetch));

		const error = await failure(source("openaire").search(query(), context(fetch)));
		expect(error.status).toBe(429);
		expect(error.message).toContain("60 min");
		expect(fetch.calls).toHaveLength(60);

		await source("openaire").search(query(), context(fetch, { apiKey: KEY }));
		expect(slots.mock.calls.at(-1)!.slice(0, 2)).toEqual(["openaire-token", 500]);

		setSystemTime(new Date(start + 3_600_000));
		await source("openaire").search(query(), context(fetch));
		expect(fetch.calls).toHaveLength(62);
	});
});

describe("DOAJ", () => {
	it("searches articles by path and checks months itself", async () => {
		const dated = (title: string, year: string, month?: string) => ({ bibjson: { ...doajArticle.bibjson, title, year, month } });
		const fetch = replying("doaj", doajArticle, dated("Too early", "2024", "1"), dated("Too late", "2025", "7"), dated("Year only", "2025"));
		const papers = await source("doaj").search(
			query({ text: 'food "panel data"', after: "2024-02-01", before: "2025-07-01" }),
			context(fetch),
		);
		expect(doajSearch(fetch.calls[0]!)).toBe('food AND "panel data" AND bibjson.year:[2024 TO 2025]');
		expect(fetch.calls[0]!.url.searchParams.get("pageSize")).toBe("50");
		expect(papers.map(paper => paper.title)).toEqual(["Food insecurity dynamics", "Year only"]);
		expect(papers[0]).toMatchObject({
			doi: DOI,
			url: "https://doaj.org/article/0a1b2c",
			oaUrl: "https://journal.example/article/1",
			pdfUrl: undefined,
			authors: ["A. Author"],
			venue: "Social Sciences Open",
			published: "2024-03",
		});
		expect(slots.mock.calls[0]!.slice(0, 2)).toEqual(["doaj", 500]);
	});

	it("keeps the limit when a dated search asked for spare rows", async () => {
		const papers = await source("doaj").search(
			query({ limit: 2, after: "2024-01-01" }),
			context(replying("doaj", doajArticle, doajArticle, doajArticle)),
		);
		expect(papers).toHaveLength(2);
	});

	it("looks a DOI up exactly, without letting it leave the search path", async () => {
		const fetch = replying("doaj", doajArticle, { bibjson: { title: "Another", identifier: [{ type: "doi", id: "10.1234/two" }] } });
		const papers = await source("doaj").search(query({ text: "", doi: DOI }), context(fetch));
		expect(papers.map(paper => paper.doi)).toEqual([DOI]);
		expect(doajSearch(fetch.calls[0]!)).toBe('doi:"10.1234\\/one"');

		await source("doaj").search(query({ text: "", doi: "10.1234/../../../x?y#z" }), context(fetch));
		expect(doajSearch(fetch.calls[1]!)).toBe('doi:"10.1234\\/..\\/..\\/..\\/x?y#z"');
	});
});

describe("HAL", () => {
	it("filters by production date and document type", async () => {
		const fetch = replying("hal", halDocument);
		const papers = await source("hal").search(
			query({ text: "climat* scénarios", after: "2023-01-01", before: "2024-01-01" }),
			context(fetch),
		);
		const { url } = fetch.calls[0]!;
		expect(url.origin + url.pathname).toBe("https://api.archives-ouvertes.fr/search/");
		expect(url.searchParams.get("q")).toBe("climat AND scénarios");
		expect(url.searchParams.getAll("fq")).toEqual([
			"-docType_s:(IMG OR VIDEO OR SON OR MAP OR SOFTWARE OR PATENT)",
			"producedDate_tdate:[2023-01-01T00:00:00Z TO 2024-01-01T00:00:00Z}",
		]);
		expect(papers).toEqual([
			{
				title: "Climate learning scenarios",
				doi: "10.1016/j.crm.2023.100512",
				arxiv: undefined,
				url: "https://hal.science/hal-04672891v1",
				pdfUrl: "https://hal.science/hal-04672891/document",
				oaUrl: "https://hal.science/hal-04672891v1",
				abstract: "Economic decision analysis.",
				authors: ["Vanessa Völz", "Jochen Hinkel"],
				venue: "Climate Risk Management",
				published: "2023-05",
			},
		]);
	});

	it("does not link a file HAL does not mark open", async () => {
		const [paper] = await source("hal").search(query(), context(replying("hal", { ...halDocument, openAccess_bool: false })));
		expect(paper).toMatchObject({ pdfUrl: undefined, oaUrl: undefined });
	});

	it("reports a rejected query, which HAL answers with HTTP 200", async () => {
		const fetch = answering(() => Response.json({ error: { msg: "Error. See help : /docs" } }));
		const error = await failure(source("hal").search(query(), context(fetch)));
		expect(error.status).toBe(502);
		expect(error.message).toContain("See help");
	});

	it("looks a DOI up exactly", async () => {
		const fetch = replying("hal", { ...halDocument, doiId_s: DOI.toUpperCase() }, halDocument);
		const papers = await source("hal").search(query({ text: "", doi: DOI }), context(fetch));
		expect(papers.map(paper => paper.doi)).toEqual([DOI]);
		expect(fetch.calls[0]!.url.searchParams.get("q")).toBe(`doiId_s:"${DOI}"`);
		expect(fetch.calls[0]!.url.searchParams.has("fq")).toBe(false);
	});
});
