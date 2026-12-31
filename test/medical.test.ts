import { afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import * as http from "../src/providers/papers/http";
import { medicalSources } from "../src/providers/papers/medical";
import type { PaperQuery, PaperSource, SourceContext } from "../src/providers/papers/types";
import type { FetchImpl } from "../src/search/types";
import { answering, type Call, failure } from "./helpers";

const KEY = "ncbi-test-key";

function source(id: string): PaperSource {
	return medicalSources.find(entry => entry.id === id)!;
}

function query(fields: Partial<PaperQuery> = {}): PaperQuery {
	return { text: "heart failure", limit: 5, ...fields };
}

function context(fetch: FetchImpl, fields: Partial<SourceContext> = {}): SourceContext {
	return { fetch, signal: new AbortController().signal, ...fields };
}

// Slots are recorded instead of waited for, so no test depends on the clock.
let slots: Mock<typeof http.waitForPaperSlot>;
beforeEach(() => {
	slots = spyOn(http, "waitForPaperSlot").mockResolvedValue(undefined);
});
afterEach(() => {
	slots.mockRestore();
	setSystemTime();
});

/** NCBI answering ESearch with `ids` and ESummary with `records`. */
function ncbi(ids: string[], records: Record<string, object>) {
	return answering(({ url }) =>
		url.pathname.endsWith("/esearch.fcgi")
			? Response.json({
					header: { type: "esearch", version: "0.3" },
					esearchresult: { count: String(ids.length), retmax: "5", retstart: "0", idlist: ids },
				})
			: Response.json({ header: { type: "esummary", version: "0.3" }, result: { uids: ids, ...records } }),
	);
}

const pubmedRecord = {
	uid: "43066005",
	pubdate: "2026 Dec",
	epubdate: "2026 Nov 20",
	source: "Test J",
	authors: [
		{ name: "Lovelace A", authtype: "Author" },
		{ name: "Hopper G", authtype: "Author" },
	],
	title: "Outcomes in <i>heart</i> failure.",
	fulljournalname: "Test journal of cardiology",
	articleids: [
		{ idtype: "pubmed", idtypen: 1, value: "43066005" },
		{ idtype: "pmc", idtypen: 8, value: "PMC13787057" },
		{ idtype: "pmcid", idtypen: 5, value: "pmc-id: PMC13787057;embargo-date: 2027/01/01;" },
		{ idtype: "doi", idtypen: 3, value: "10.1234/HF.1" },
	],
};
const pmcRecord = {
	uid: "2939406",
	pubdate: "2010",
	epubdate: "2010 Aug 5",
	printpubdate: "",
	source: "Int J Test",
	authors: [{ name: "Curie M", authtype: "Author" }],
	title: "An open article.",
	fulljournalname: "International journal of tests",
	articleids: [
		{ idtype: "pmid", value: "20871656" },
		{ idtype: "pmcid", value: "PMC2939406" },
		{ idtype: "doi", value: "10.1234/open.1" },
	],
};

describe("PubMed and PubMed Central", () => {
	it("searches PubMed by relevance and date, keeping NCBI's order", async () => {
		const second = { ...pubmedRecord, uid: "2", title: "Second", articleids: [], pubdate: "2019 Nov-Dec", epubdate: "" };
		const fetch = ncbi(["43066005", "2"], { "2": second, "43066005": pubmedRecord });
		const papers = await source("pubmed").search(query({ after: "2024-01-01", before: "2027-01-01" }), context(fetch));

		const [search, summary] = fetch.calls.map(call => Object.fromEntries(call.url.searchParams));
		expect(search).toEqual({
			db: "pubmed",
			retmode: "json",
			tool: "omp-search",
			term: "(heart failure)",
			retmax: "5",
			sort: "relevance",
			datetype: "pdat",
			mindate: "2024/01/01",
			maxdate: "2026/12/31",
		});
		expect(summary).toMatchObject({ db: "pubmed", id: "43066005,2" });
		expect(papers.map(paper => paper.title)).toEqual(["Outcomes in heart failure", "Second"]);
		expect(papers[0]).toMatchObject({
			doi: "10.1234/hf.1",
			url: "https://pubmed.ncbi.nlm.nih.gov/43066005/",
			authors: ["Lovelace A", "Hopper G"],
			venue: "Test journal of cardiology",
			published: "2026-11-20",
		});
		expect(papers[1]).toMatchObject({ url: "https://pubmed.ncbi.nlm.nih.gov/2/", published: "2019-11" });
	});

	it("bounds an open-ended date range on both sides", async () => {
		const fetch = ncbi([], {});
		await source("pmc").search(query({ after: "2024-01-01" }), context(fetch));
		expect(fetch.calls[0]!.url.searchParams.get("mindate")).toBe("2024/01/01");
		expect(fetch.calls[0]!.url.searchParams.get("maxdate")).toBe("3000/12/31");
	});

	it("links the PMC copy only once its embargo has ended", async () => {
		const oaUrl = async () =>
			(await source("pubmed").search(query(), context(ncbi(["43066005"], { "43066005": pubmedRecord }))))[0]!.oaUrl;
		setSystemTime(new Date("2026-12-31T12:00:00Z"));
		expect(await oaUrl()).toBeUndefined();
		setSystemTime(new Date("2027-01-01T12:00:00Z"));
		expect(await oaUrl()).toBe("https://pmc.ncbi.nlm.nih.gov/articles/PMC13787057/");
	});

	it("searches PMC without embargoed articles", async () => {
		const fetch = ncbi(["2939406"], { "2939406": pmcRecord });
		const papers = await source("pmc").search(query(), context(fetch));
		expect(fetch.calls.map(call => call.url.searchParams.get("db"))).toEqual(["pmc", "pmc"]);
		expect(fetch.calls[0]!.url.searchParams.get("term")).toBe('(heart failure) NOT "pmc embargo"[filter]');
		const page = "https://pmc.ncbi.nlm.nih.gov/articles/PMC2939406/";
		expect(papers).toEqual([
			{
				title: "An open article",
				doi: "10.1234/open.1",
				url: page,
				oaUrl: page,
				authors: ["Curie M"],
				venue: "International journal of tests",
				published: "2010-08-05",
			},
		]);
	});

	it("looks a DOI up by its field and drops other papers", async () => {
		const other = { ...pubmedRecord, uid: "2", articleids: [{ idtype: "doi", value: "10.1234/other" }] };
		const fetch = ncbi(["2", "43066005"], { "2": other, "43066005": pubmedRecord });
		const papers = await source("pubmed").search(query({ text: "", doi: "10.1234/hf.1" }), context(fetch));
		expect(fetch.calls[0]!.url.searchParams.get("term")).toBe('"10.1234/hf.1"[aid]');
		expect(papers.map(paper => paper.doi)).toEqual(["10.1234/hf.1"]);

		const pmc = ncbi([], {});
		expect(await source("pmc").search(query({ text: "", doi: "10.1234/hf.1" }), context(pmc))).toEqual([]);
		expect(pmc.calls[0]!.url.searchParams.get("term")).toStartWith('"10.1234/hf.1"[lid]');
	});

	it("asks for no summaries when nothing matched", async () => {
		const fetch = ncbi([], {});
		expect(await source("pubmed").search(query(), context(fetch))).toEqual([]);
		expect(fetch.calls).toHaveLength(1);
	});

	it("skips ids without a record, but not a wholly failed summary", async () => {
		const missing = { uid: "9", error: "cannot get document summary" };
		const fetch = ncbi(["9", "2939406"], { "9": missing, "2939406": pmcRecord });
		expect(await source("pmc").search(query(), context(fetch))).toHaveLength(1);
		const error = await failure(source("pmc").search(query(), context(ncbi(["9"], { "9": missing }))));
		expect(error.message).toContain("unexpected answer");
	});

	it("shares one request budget, faster with a key", async () => {
		const reply = () => ncbi(["2939406"], { "2939406": pmcRecord });
		await source("pubmed").search(query(), context(reply()));
		await source("pmc").search(query(), context(reply(), { apiKey: KEY }));
		const [keyless, , keyed] = slots.mock.calls;
		expect(slots.mock.calls.map(([pool]) => pool)).toEqual(["ncbi", "ncbi", "ncbi", "ncbi"]);
		expect(keyless![1]).toBeGreaterThanOrEqual(1_000 / 3);
		expect(keyed![1]).toBeGreaterThanOrEqual(100);
		expect(keyed![1]).toBeLessThan(keyless![1]);
	});

	it("sends key and contact address with both requests and follows no redirect", async () => {
		const answer = ncbi(["43066005"], { "43066005": pubmedRecord });
		const redirects: unknown[] = [];
		const fetch: FetchImpl = (input, init) => {
			redirects.push(init?.redirect);
			return answer(input, init);
		};
		await source("pubmed").search(query(), context(fetch, { apiKey: KEY, email: "person@example.org" }));
		expect(redirects).toEqual(["error", "error"]);
		for (const { url } of answer.calls) {
			expect(url.searchParams.get("api_key")).toBe(KEY);
			expect(url.searchParams.get("email")).toBe("person@example.org");
		}
	});

	it("takes a new slot for the retry after a rate limit", async () => {
		let limited = false;
		const answer = ncbi([], {});
		const fetch: FetchImpl = (input, init) => {
			if (limited) return answer(input, init);
			limited = true;
			const body = { error: "API rate limit exceeded", count: "4" };
			return Promise.resolve(Response.json(body, { status: 429, headers: { "Retry-After": "0" } }));
		};
		expect(await source("pubmed").search(query(), context(fetch))).toEqual([]);
		expect(slots).toHaveBeenCalledTimes(2);
	});

	it("reports a long rate limit, a refused key and an error sent as 200", async () => {
		const limit = () =>
			Response.json({ error: "API rate limit exceeded" }, { status: 429, headers: { "Retry-After": "60" } });
		expect(await failure(source("pubmed").search(query(), context(answering(limit))))).toMatchObject({
			status: 429,
			message: "PubMed HTTP 429: API rate limit exceeded",
		});
		const refused = () => Response.json({ error: "API key invalid" }, { status: 400 });
		const denied = await failure(source("pmc").search(query(), context(answering(refused), { apiKey: KEY })));
		expect(denied).toMatchObject({ status: 400, message: "PubMed Central HTTP 400: API key invalid" });
		const broken = () => Response.json({ esearchresult: { ERROR: "Search Backend failed" } });
		const error = await failure(source("pubmed").search(query(), context(answering(broken))));
		expect(error.message).toContain("Search Backend failed");
	});

	it("keeps the key out of errors that quote the request", async () => {
		const fetch = answering(({ url }) => new Response(`Bad request: ${url.search}`, { status: 400 }));
		const error = await failure(source("pubmed").search(query({ text: "x" }), context(fetch, { apiKey: KEY })));
		expect(error.message).toContain("[redacted]");
		expect(error.message).not.toContain(KEY);
		expect(error.status).toBe(400);
	});
});

const servers = [
	{ id: "biorxiv", name: "bioRxiv", other: "medRxiv" },
	{ id: "medrxiv", name: "medRxiv", other: "bioRxiv" },
];

for (const { id, name, other } of servers) {
	const doi = "10.64898/2026.08.12.744382";
	const hit = {
		id: "PPR1367458",
		source: "PPR",
		doi,
		title: "A preprint.",
		authorString: "Lovelace A, Hopper G.",
		authorList: { author: [{ fullName: "Lovelace A" }, { fullName: "Hopper G" }] },
		pubYear: "2026",
		abstractText: "<h4>Background</h4>Text.",
		firstPublicationDate: "2026-08-12",
		versionNumber: 2,
		citedByCount: 3,
		bookOrReportDetails: { publisher: name, yearOfPublication: 2026 },
	};
	const version = {
		doi,
		title: "A preprint",
		authors: "Lovelace, A.; Hopper, G.",
		date: "2026-8-17",
		version: "1",
		type: "new results",
		abstract: "\n  First abstract.",
		published: "NA",
		server: name,
	};
	const details = (...collection: object[]) =>
		answering(() => Response.json({ messages: [{ status: "ok", category: "all" }], collection }));

	describe(name, () => {
		it("searches Europe PMC for its own preprints only", async () => {
			const result = [
				{ ...hit, id: "PPR1", bookOrReportDetails: { publisher: other } },
				{ ...hit, id: "2", source: "MED" },
				{ ...hit, id: "PPR3", bookOrReportDetails: null },
				hit,
			];
			const fetch = answering(() => Response.json({ hitCount: 4, resultList: { result } }));
			const papers = await source(id).search(query({ after: "2024-01-01", before: "2027-01-01" }), context(fetch));
			const { url } = fetch.calls[0]!;
			expect(url.origin + url.pathname).toBe("https://www.ebi.ac.uk/europepmc/webservices/rest/search");
			expect(url.searchParams.get("query")).toBe(
				`(heart failure) AND SRC:PPR AND PUBLISHER:"${name}" AND FIRST_PDATE:[2024-01-01 TO 2026-12-31]`,
			);
			expect(papers).toHaveLength(1);
			expect(papers[0]).toMatchObject({
				title: "A preprint",
				doi,
				url: "https://europepmc.org/article/PPR/PPR1367458",
				abstract: "Background Text.",
				authors: ["Lovelace A", "Hopper G"],
				venue: `${name} (v2)`,
				published: "2026-08-12",
				citations: 3,
			});
		});

		it("looks a DOI up on the server: latest version, first date", async () => {
			const revised = { ...version, version: "10", date: "2026-10-02", title: "Revised", abstract: "Second." };
			const fetch = details(revised, { ...version, version: "2", date: "2026-09-01" }, version);
			const papers = await source(id).search(query({ text: "", doi }), context(fetch));
			expect(fetch.calls.map(call => call.url.href)).toEqual([`https://api.biorxiv.org/details/${id}/${doi}/na/json`]);
			expect(papers).toEqual([
				{
					title: "Revised",
					doi,
					oaUrl: `https://www.${id}.org/content/${doi}v10`,
					abstract: "Second.",
					authors: ["A. Lovelace", "G. Hopper"],
					venue: `${name} (v10, 2026-10-02)`,
					published: "2026-08-17",
				},
			]);
		});

		it("answers a versioned DOI with that version or nothing", async () => {
			const withdrawn = { ...version, version: "2", date: "2026-09-01", type: "WITHDRAWN" };
			const lookup = (wanted: string) =>
				source(id).search(query({ text: "", doi: doi + wanted }), context(details(version, withdrawn)));
			expect((await lookup("v1"))[0]?.venue).toBe(`${name} (v1, 2026-08-17)`);
			expect((await lookup("v2"))[0]?.venue).toBe(`${name} (v2, 2026-09-01, withdrawn)`);
			expect(await lookup("v3")).toEqual([]);
		});

		it("finds nothing for a DOI the server does not hold, and never asks another index", async () => {
			const fetch = answering(() => Response.json({ messages: [{ status: "no posts found" }], collection: [] }));
			expect(await source(id).search(query({ text: "", doi }), context(fetch))).toEqual([]);
			expect(fetch.calls).toHaveLength(1);
			const foreign = details({ ...version, server: other }, { ...version, doi: "10.1101/1" });
			expect(await source(id).search(query({ text: "", doi }), context(foreign))).toEqual([]);
		});

		it("reports errors that arrive as 200", async () => {
			const rejected = answering(() => Response.json({ errCode: 404, errMsg: "Invalid page size provided." }));
			expect((await failure(source(id).search(query(), context(rejected)))).message).toBe(
				`${name} (via Europe PMC) returned an error: Invalid page size provided.`,
			);
			const invalid = answering(() => Response.json({ messages: [{ status: "non-numeric value supplied" }] }));
			expect((await failure(source(id).search(query({ doi }), context(invalid)))).message).toContain("non-numeric");
		});

		it("reports an outage with its status", async () => {
			const fetch = answering(() => new Response("Service Temporarily Unavailable", { status: 503 }));
			expect((await failure(source(id).search(query(), context(fetch)))).status).toBe(503);
			expect((await failure(source(id).search(query({ doi }), context(fetch)))).status).toBe(503);
		});

		it("accepts both DOI prefixes and refuses journal DOIs", () => {
			for (const own of [doi, `${doi}v2`, "10.1101/339747", "10.1101/2020.09.09.20191205"]) {
				expect(source(id).unsupported(query({ text: "", doi: own }))).toBeUndefined();
			}
			for (const foreign of ["10.1101/gr.123.1", "10.1234/2020.09.09.20191205"]) {
				expect(source(id).unsupported(query({ text: "", doi: foreign }))).toBeDefined();
			}
		});
	});
}

describe("every medical source", () => {
	it("takes an optional ncbi key for the NCBI databases only", () => {
		expect(medicalSources.map(({ id, keyProvider }) => [id, keyProvider])).toEqual([
			["pubmed", "ncbi"],
			["pmc", "ncbi"],
			["biorxiv", undefined],
			["medrxiv", undefined],
		]);
		for (const entry of medicalSources) expect(entry.unsupported(query(), new Set())).toBeUndefined();
	});

	it("refuses citation hops and queries without words", () => {
		for (const entry of medicalSources) {
			expect(entry.unsupported(query({ cites: { doi: "10.1101/1" } }))).toContain("no citation hops");
			expect(entry.unsupported(query({ refs: { doi: "10.1101/1" } }))).toContain("no citation hops");
			expect(entry.unsupported(query({ text: '"()" [:]' }))).toContain("keywords");
		}
	});

	it("sends query syntax as plain words, so a keyword cannot widen the search", async () => {
		const text = '[Ca2+] signalling) OR SRC:MED "heart (attack)"';
		const plain = '(Ca2+ signalling or SRC MED "heart (attack)")';
		const reply = ({ url }: Call) =>
			Response.json(
				url.hostname === "www.ebi.ac.uk" ? { resultList: { result: [] } } : { esearchresult: { idlist: [] } },
			);
		for (const entry of medicalSources) {
			const fetch = answering(reply);
			await entry.search(query({ text }), context(fetch));
			const { searchParams } = fetch.calls[0]!.url;
			expect(searchParams.get("term") ?? searchParams.get("query")).toStartWith(plain);
		}
	});

	it("sends nothing once cancelled while waiting for its turn", async () => {
		slots.mockImplementation(async (_pool, _interval, signal) => signal.throwIfAborted());
		for (const entry of medicalSources) {
			const fetch = answering(() => Response.json({}));
			await failure(entry.search(query(), context(fetch, { signal: AbortSignal.abort() })));
			expect(fetch.calls).toEqual([]);
		}
	});
});
