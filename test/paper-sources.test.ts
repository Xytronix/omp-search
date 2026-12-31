import { expect, it } from "bun:test";
import { answering, failure, isKeyless, isolate, isOffered, load, search } from "./helpers";

isolate();
const doi = "10.1234/one";
const page = "https://example.org/open";
const pdf = `${page}.pdf`;
const work = { doi, display_name: "A paper" };

it("uses OpenAlex OA data without a contact address or an extra request", async () => {
	const fetch = answering(() => Response.json({ ...work, best_oa_location: { landing_page_url: page } }));
	const response = await search("openalex", fetch, { query: `doi:${doi}` });
	expect(fetch.calls.map(call => call.url.hostname)).toEqual(["api.openalex.org"]);
	expect(fetch.calls[0]!.url.searchParams.has("mailto")).toBe(false);
	expect(response.sources[0]?.snippet).toContain(`Open access: ${page}`);
	expect(response.sources[0]?.snippet).not.toContain("PDF:");
});

it("only enriches missing OA links via v2 with a user-supplied address", async () => {
	const fetch = answering(({ url }) => url.hostname === "api.unpaywall.org"
		? Response.json({ is_oa: true, best_oa_location: { url_for_pdf: pdf } })
		: Response.json({ results: [work, { ...work, doi: "10.1234/two", display_name: "Other", best_oa_location: { pdf_url: "https://example.org/two.pdf" } }] }));
	const result = await search("papers", fetch, { settings: { "papers.sources": "openalex", "papers.email": "person+oa@example.org" } });
	expect(fetch.calls.map(call => call.url.hostname)).toEqual(["api.openalex.org", "api.unpaywall.org"]);
	expect(fetch.calls[1]!.url.searchParams.get("email")).toBe("person+oa@example.org");
	expect(result.sources[0]?.snippet).toContain(`PDF: ${pdf}`);
});

it("keeps metadata when v2 rejects a contact address", async () => {
	const fetch = answering(({ url }) => url.hostname === "api.crossref.org"
		? Response.json({ message: { DOI: doi, title: ["A paper"] } })
		: Response.json({ error: true }, { status: 422 }));
	const result = await search("crossref", fetch, { query: `doi:${doi}`, settings: { "papers.email": "test@example.org" } });
	expect(result.sources[0]?.url).toBe(`https://doi.org/${doi}`);
	expect(fetch.calls).toHaveLength(2);
});

it("rejects unsupported citation hops without switching indexes", async () => {
	const fetch = answering(() => Response.json({}));
	expect((await failure(search("crossref", fetch, { query: `refs:${doi}` }))).status).toBe(400);
	expect(fetch.calls).toEqual([]);
});

it("asks SerpApi once and no other index when Scholar authentication fails", async () => {
	const fetch = answering(() => Response.json({ error: "denied" }, { status: 403 }));
	expect((await failure(search("scholar", fetch, { keys: { serpapi: "test-key" } }))).message).toContain("403 forbidden");
	expect(fetch.calls.map(call => call.url.hostname)).toEqual(["serpapi.com"]);
});

it("names an exhausted SerpApi quota for Scholar", async () => {
	const fetch = answering(() => Response.json({ error: "Your account has run out of searches." }, { status: 429 }));
	const error = await failure(search("scholar", fetch, { keys: { serpapi: "test-key" } }));
	expect(error.message).toContain("quota exhausted");
	expect(fetch.calls).toHaveLength(1);
});

it("requires the SerpApi key for Scholar on its own, but not for papers", async () => {
	const required = (id: string) =>
		[load().engines.get(id)!.credentials ?? []].flat().filter(({ optional }) => !optional).map(({ id }) => id);
	expect(required("scholar")).toEqual(["serpapi"]);
	expect(required("papers")).toEqual([]);
	expect(isKeyless("scholar")).toBe(false);
	expect(await isOffered("scholar", { core: "core-key" })).toBe(false);
	expect(await isOffered("scholar", { serpapi: "test-key" })).toBe(true);
});

it("skips Scholar in papers without a SerpApi key", async () => {
	const fetch = answering(() => Response.json({ message: { items: [{ DOI: doi, title: ["A paper"] }] } }));
	const settings = { "papers.sources": "scholar,crossref" };
	const { answer, sources } = await search("papers", fetch, { settings });
	expect(sources.map(({ url }) => url)).toEqual([`https://doi.org/${doi}`]);
	expect(answer).toContain("Google Scholar skipped");
	expect(fetch.calls.map(call => call.url.hostname)).toEqual(["api.crossref.org"]);

	fetch.calls.length = 0;
	const alone = await failure(search("papers", fetch, { settings: { "papers.sources": "scholar" } }));
	expect(alone.status).toBe(400);
	expect(fetch.calls).toEqual([]);
});
