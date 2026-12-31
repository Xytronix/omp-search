import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as http from "../src/providers/papers/http";
import { preprintsSources } from "../src/providers/papers/preprints";
import type { PaperQuery, PaperSource, SourceContext } from "../src/providers/papers/types";
import type { FetchImpl } from "../src/search/types";
import { failure } from "./helpers";

const TOKEN = "openreview-test-token";
const KEYS: ReadonlySet<string> = new Set(["openreview"]);

function source(id: string): PaperSource {
	return preprintsSources.find(entry => entry.id === id)!;
}

function query(fields: Partial<PaperQuery> = {}): PaperQuery {
	return { text: "graph learning", limit: 5, ...fields };
}

function context(fetch: FetchImpl, fields: Partial<SourceContext> = {}): SourceContext {
	return { fetch, signal: new AbortController().signal, ...fields };
}

/** A fetch that records each request's URL and options and answers it with `reply`. */
function recording(reply: () => Response | Promise<Response>) {
	const calls: { url: URL; init: RequestInit }[] = [];
	const fetch: FetchImpl = async (input, init = {}) => {
		calls.push({ url: new URL(String(input)), init });
		return reply();
	};
	return { fetch, calls };
}

// Slots are recorded instead of waited for, so no test depends on the clock.
let slots: Mock<typeof http.waitForPaperSlot>;
beforeEach(() => {
	slots = spyOn(http, "waitForPaperSlot").mockResolvedValue(undefined);
});
afterEach(() => {
	slots.mockRestore();
});

function usedSlots() {
	return slots.mock.calls.map(([pool, interval]) => [pool, interval]);
}

it("refuses citation hops and queries without a word", () => {
	for (const entry of preprintsSources) {
		expect(entry.unsupported(query(), KEYS)).toBeUndefined();
		expect(entry.unsupported(query({ cites: { doi: "10.1145/1" } }), KEYS)).toBe("no citation hops");
		expect(entry.unsupported(query({ refs: { doi: "10.1145/1" } }), KEYS)).toBe("no citation hops");
		expect(entry.unsupported(query({ text: '(*) "" !' }), KEYS)).toBe("no searchable keywords");
	}
});

describe("arXiv", () => {
	// Structure and values follow the example response in the arXiv API manual.
	const entry = `<entry>
    <id>http://arxiv.org/abs/hep-ex/0307015v1</id>
    <published>2003-07-07T13:46:39-04:00</published>
    <updated>2003-07-07T13:46:39-04:00</updated>
    <title>Multi-Electron Production at High Transverse Momenta in ep Collisions at
      HERA</title>
    <summary>  Yields for p_T &lt; 100 GeV &amp; above
    are measured. </summary>
    <author><name>H1 Collaboration</name></author>
    <arxiv:doi>10.1140/EPJC/s2003-01326-x 10.1140/epjc/erratum</arxiv:doi>
    <arxiv:journal_ref>Eur.Phys.J. C31 (2003) 17-29</arxiv:journal_ref>
    <link href="http://arxiv.org/abs/hep-ex/0307015v1" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/hep-ex/0307015v1" rel="related" type="application/pdf"/>
    <arxiv:primary_category term="hep-ex" scheme="http://arxiv.org/schemas/atom"/>
    <category term="hep-ex" scheme="http://arxiv.org/schemas/atom"/>
  </entry>`;
	const plainEntry = `<entry><id>http://arxiv.org/abs/2005.11401v4</id><title>RAG</title>
    <published>2020-05-22T21:34:34Z</published><arxiv:primary_category term="cs.CL"/></entry>`;
	const feed = (...entries: string[]) => `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>ArXiv Query</title><id>http://arxiv.org/api/x</id>
  ${entries.join("\n")}
</feed>
`;

	it("maps an entry with its version and category", async () => {
		const { fetch, calls } = recording(() => new Response(feed(entry, plainEntry)));
		const [paper, plain] = await source("arxiv").search(query(), context(fetch));
		expect(paper).toEqual({
			title: "Multi-Electron Production at High Transverse Momenta in ep Collisions at HERA",
			doi: "10.1140/epjc/s2003-01326-x",
			arxiv: "hep-ex/0307015",
			url: "https://arxiv.org/abs/hep-ex/0307015v1",
			pdfUrl: "https://arxiv.org/pdf/hep-ex/0307015v1",
			abstract: "Yields for p_T < 100 GeV & above are measured.",
			authors: ["H1 Collaboration"],
			venue: "Eur.Phys.J. C31 (2003) 17-29 (arXiv hep-ex v1)",
			published: "2003-07-07",
		});
		expect(plain).toMatchObject({ arxiv: "2005.11401", venue: "arXiv cs.CL v4", published: "2020-05-22" });
		expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe("https://export.arxiv.org/api/query");
		expect(calls[0]!.init.redirect).toBe("error");
		expect(usedSlots()).toEqual([["arxiv", 3_100]]);
	});

	it("requires every keyword, keeps syntax characters literal and bounds the date", async () => {
		const { fetch, calls } = recording(() => new Response(feed(entry, plainEntry)));
		const papers = await source("arxiv").search(
			query({ text: 'BERT: pre-training OR "large (language) model"', after: "2020-01-01", before: "2021-01-01" }),
			context(fetch),
		);
		expect(calls[0]!.url.searchParams.get("search_query")).toBe(
			'all:"BERT:" AND all:"pre-training" AND all:"large (language) model" AND submittedDate:[202001010000 TO 202012312359]',
		);
		expect(papers.map(paper => paper.arxiv)).toEqual(["2005.11401"]);
	});

	it("looks up arXiv DOIs only", async () => {
		const arxiv = source("arxiv");
		expect(arxiv.unsupported(query({ text: "", doi: "10.1145/1" }))).toContain("arXiv DOIs");
		const doi = "10.48550/arxiv.2005.11401";
		expect(arxiv.unsupported(query({ text: "", doi }))).toBeUndefined();
		const { fetch, calls } = recording(() => new Response(feed(plainEntry)));
		expect(await arxiv.search(query({ text: "", doi }), context(fetch))).toHaveLength(1);
		expect(calls[0]!.url.searchParams.get("id_list")).toBe("2005.11401");
		const other = recording(() => new Response(feed(entry)));
		expect(await arxiv.search(query({ text: "", doi }), context(other.fetch))).toEqual([]);
	});

	it("treats an empty feed as no results", async () => {
		const { fetch } = recording(() => new Response(feed()));
		expect(await source("arxiv").search(query(), context(fetch))).toEqual([]);
	});

	it("reports error feeds, incomplete feeds, other markup and document types", async () => {
		const run = (body: string, status = 200) =>
			failure(source("arxiv").search(query(), context(recording(() => new Response(body, { status })).fetch)));
		const rejected = feed(
			"<entry><id>http://arxiv.org/api/errors#bad</id><title>Error</title><summary>incorrect id format</summary></entry>",
		);
		for (const status of [200, 400]) {
			const error = await run(rejected, status);
			expect(error.status).toBe(400);
			expect(error.message).toContain("incorrect id format");
		}
		const invalid = [
			feed(entry).slice(0, -20),
			"<html><body>Maintenance</body></html>",
			feed(entry).replace("<feed", '<!DOCTYPE feed [<!ENTITY x SYSTEM "file:///etc/passwd">]><feed'),
		];
		for (const body of invalid) expect((await run(body)).status).toBe(502);
	});

	it("does not retry a rate limit", async () => {
		const { fetch, calls } = recording(() => new Response("Rate exceeded.", { status: 429 }));
		const error = await failure(source("arxiv").search(query(), context(fetch)));
		expect(error.status).toBe(429);
		expect(calls).toHaveLength(1);
	});

	it("sends one request at a time, and a cancelled search gives up its turn", async () => {
		const { promise: answer, resolve } = Promise.withResolvers<Response>();
		const { promise: started, resolve: start } = Promise.withResolvers<void>();
		const slow = recording(() => {
			start();
			return answer;
		});
		const next = recording(() => new Response(feed(plainEntry)));
		const cancelled = new AbortController();
		const first = source("arxiv").search(query(), context(slow.fetch));
		const second = failure(source("arxiv").search(query(), context(next.fetch, { signal: cancelled.signal })));
		const third = source("arxiv").search(query(), context(next.fetch));
		cancelled.abort();
		await second;
		await started;
		expect(slow.calls).toHaveLength(1);
		expect(next.calls).toHaveLength(0);
		resolve(new Response(feed(plainEntry)));
		expect(await first).toHaveLength(1);
		expect(await third).toHaveLength(1);
		expect(next.calls).toHaveLength(1);
	});
});

describe("OpenReview", () => {
	// Field names and nesting follow the API v2 schema and its documented example note.
	const note = {
		id: "WEIzUBsDX6",
		forum: "WEIzUBsDX6",
		readers: ["everyone"],
		cdate: Date.UTC(2024, 8, 27),
		pdate: Date.UTC(2025, 0, 22),
		externalIds: ["dblp:conf/tc/User25", "doi:10.1609/AAAI.v39i1.32013", "arxiv:2410.00001"],
		content: {
			title: { value: "Paper title 1" },
			abstract: { value: "This is an abstract 1" },
			authors: { value: ["First Last", "Andrew Mc"] },
			venue: { value: "TC 2025 Poster" },
			pdf: { value: "/pdf/0123456789abcdef.pdf" },
		},
	};
	const run = (notes: object[], fields: Partial<PaperQuery> = {}) => {
		const recorded = recording(() => Response.json({ notes, count: notes.length }));
		return { ...recorded, papers: source("openreview").search(query(fields), context(recorded.fetch, { apiKey: TOKEN })) };
	};

	it("needs a token", async () => {
		const { keyProvider, unsupported } = source("openreview");
		expect(keyProvider).toBe("openreview");
		expect(unsupported(query())).toContain("access token");
		const { fetch, calls } = recording(() => Response.json({ notes: [] }));
		expect((await failure(source("openreview").search(query(), context(fetch)))).status).toBe(401);
		expect(calls).toEqual([]);
	});

	it("searches submissions with the token in a header only", async () => {
		const { papers, calls } = run([note]);
		expect(await papers).toEqual([
			{
				title: "Paper title 1",
				doi: "10.1609/aaai.v39i1.32013",
				arxiv: "2410.00001",
				url: "https://openreview.net/forum?id=WEIzUBsDX6",
				pdfUrl: "https://openreview.net/pdf?id=WEIzUBsDX6",
				abstract: "This is an abstract 1",
				authors: ["First Last", "Andrew Mc"],
				venue: "TC 2025 Poster",
				published: "2025-01-22",
			},
		]);
		const { url, init } = calls[0]!;
		expect(url.origin + url.pathname).toBe("https://api2.openreview.net/notes/search");
		expect(Object.fromEntries(url.searchParams)).toMatchObject({ term: "graph learning", source: "forum" });
		expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
		expect(url.href).not.toContain(TOKEN);
		expect(init.redirect).toBe("error");
	});

	it("drops notes and fields the public cannot read", async () => {
		const hidden = [
			{ ...note, readers: ["TC/2025/Conference", "TC/2025/Conference/Submission1/Authors"] },
			{ ...note, readers: undefined },
			{ ...note, nonreaders: ["TC/2025/Conference/Submission1/Reviewers"] },
			{ ...note, ddate: Date.UTC(2025, 1, 1) },
			{ ...note, id: "OvggXPAvUK" },
			{ ...note, content: { title: { value: "Secret title", readers: ["TC/2025/Conference"] } } },
		];
		expect(await run(hidden).papers).toEqual([]);
		const blind = { ...note.content, authors: { value: ["Hidden Name"], readers: ["TC/2025/Conference"] } };
		const [paper] = await run([{ ...note, content: blind }]).papers;
		expect(paper!.title).toBe("Paper title 1");
		expect(paper!.authors).toEqual([]);
	});

	it("applies date bounds to the hits", async () => {
		expect(await run([note], { after: "2025-01-22", before: "2025-01-23" }).papers).toHaveLength(1);
		expect(await run([note], { after: "2025-01-23" }).papers).toEqual([]);
		expect(await run([note], { before: "2025-01-22" }).papers).toEqual([]);
	});

	it("looks a DOI up by its registered identifier and keeps only that work", async () => {
		const doi = "10.1609/aaai.v39i1.32013";
		const found = run([note], { text: "", doi });
		expect(await found.papers).toHaveLength(1);
		expect(found.calls[0]!.url.pathname).toBe("/notes");
		expect(found.calls[0]!.url.searchParams.get("externalId")).toBe(`doi:${doi}`);
		const preprint = run([note], { text: "", doi: "10.48550/arxiv.2410.00001" });
		expect(await preprint.papers).toHaveLength(1);
		expect(preprint.calls[0]!.url.searchParams.get("externalId")).toBe("arxiv:2410.00001");
		expect(await run([note], { text: "", doi: "10.1609/other" }).papers).toEqual([]);
	});

	it("keeps a failure's status but not its body", async () => {
		for (const status of [401, 403, 500]) {
			const { fetch } = recording(() =>
				Response.json({ status, name: "TokenExpiredError", message: `Token ${TOKEN} has expired` }, { status }),
			);
			const error = await failure(source("openreview").search(query(), context(fetch, { apiKey: TOKEN })));
			expect(error.status).toBe(status);
			expect(error.message).not.toContain(TOKEN);
		}
	});

	it("takes a slot for the retry of a short rate limit too", async () => {
		const replies = [
			new Response("", { status: 429, headers: { "Retry-After": "0" } }),
			Response.json({ notes: [note] }),
		];
		const { fetch, calls } = recording(() => replies.shift()!);
		expect(await source("openreview").search(query(), context(fetch, { apiKey: TOKEN }))).toHaveLength(1);
		expect(calls).toHaveLength(2);
		expect(usedSlots()).toEqual([
			["openreview", 1_000],
			["openreview", 1_000],
		]);
	});
});

describe("dblp", () => {
	const preprint = {
		key: "journals/corr/abs-2510-10008",
		title: "Graph Learning &amp; Attacks.",
		venue: "CoRR",
		volume: "abs/2510.10008",
		year: "2025",
		type: "Informal and Other Publications",
		access: "open",
		doi: "10.48550/ARXIV.2510.10008",
		ee: "https://doi.org/10.48550/arXiv.2510.10008",
		url: "https://dblp.org/rec/journals/corr/abs-2510-10008",
		authors: { author: [{ "@pid": "1/2-2", text: "Meng Xi 0002" }, { "@pid": "3/4", text: "Sihan Lv" }] },
	};
	// One author is an object rather than a list, while `venue` and `ee` may be either.
	const article = {
		title: "Learning on a Graph.",
		venue: ["ICML", "PMLR"],
		year: "2023",
		access: "closed",
		ee: ["https://example.org/paper", "https://doi.org/10.1145/9"],
		url: "https://dblp.org/rec/conf/icml/Solo23",
		authors: { author: { text: "Solo" } },
	};
	const answer = (...infos: object[]) =>
		Response.json({ result: { hits: { "@total": String(infos.length), hit: infos.map(info => ({ info })) } } });

	it("identifies the application and maps hits", async () => {
		const { fetch, calls } = recording(() => answer(preprint, article));
		const papers = await source("dblp").search(query(), context(fetch, { email: "person@example.org" }));
		expect(papers[0]).toMatchObject({
			title: "Graph Learning & Attacks",
			doi: "10.48550/arxiv.2510.10008",
			arxiv: "2510.10008",
			url: "https://dblp.org/rec/journals/corr/abs-2510-10008",
			oaUrl: "https://doi.org/10.48550/arXiv.2510.10008",
			authors: ["Meng Xi", "Sihan Lv"],
			venue: "CoRR",
			published: "2025",
		});
		expect(papers[1]).toMatchObject({ doi: "10.1145/9", authors: ["Solo"], venue: "ICML, PMLR" });
		expect(papers[1]!.oaUrl).toBeUndefined();
		const { url, init } = calls[0]!;
		expect(url.origin + url.pathname).toBe("https://api.dblp.org/v1/search/publ/api");
		expect(url.searchParams.get("app")).toMatch(/^[\w-]+_[\d.]+$/);
		expect(url.searchParams.get("email")).toBe("person@example.org");
		expect(url.searchParams.get("h")).toBe("5");
		expect(init.redirect).toBe("error");
		expect(usedSlots()).toEqual([["dblp", 500]]);
	});

	it("applies phrases and year bounds that dblp cannot", async () => {
		const run = async (fields: Partial<PaperQuery>) => {
			const { fetch, calls } = recording(() => answer(preprint, article));
			const papers = await source("dblp").search(query(fields), context(fetch));
			return { q: calls[0]!.url.searchParams.get("q"), years: papers.map(paper => paper.published) };
		};
		expect(await run({ text: '"graph-learning" year:2025|x$' })).toEqual({ q: "graph learning year 2025 x", years: ["2025"] });
		expect((await run({ after: "2025-06-01" })).years).toEqual(["2025"]);
		expect((await run({ before: "2025-01-01" })).years).toEqual(["2023"]);
	});

	it("accepts a single hit and an answer without hits", async () => {
		const run = (hits: object) =>
			source("dblp").search(query(), context(recording(() => Response.json({ result: { hits } })).fetch));
		expect(await run({ "@total": "1", hit: { info: article } })).toHaveLength(1);
		const linked = { ...article, ee: "https://doi.org/10.48550/arXiv.2301.00001" };
		expect((await run({ "@total": "1", hit: { info: linked } }))[0]).toMatchObject({
			doi: "10.48550/arxiv.2301.00001",
			arxiv: "2301.00001",
		});
		expect(await run({ "@total": "0" })).toEqual([]);
	});

	it("reports a DOI lookup as unsupported", () => {
		expect(source("dblp").unsupported(query({ text: "", doi: "10.1145/9" }))).toContain("DOI");
	});

	it("reports rate limits without retrying, and bot-check pages", async () => {
		const limited = recording(() => new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "1" } }));
		expect((await failure(source("dblp").search(query(), context(limited.fetch)))).status).toBe(429);
		expect(limited.calls).toHaveLength(1);
		const page = recording(() => new Response("<html>Making sure you're not a bot!</html>", { status: 202 }));
		expect((await failure(source("dblp").search(query(), context(page.fetch)))).status).toBe(502);
	});
});
