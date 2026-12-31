import { expect, it } from "bun:test";
import { waitForPaperSlot } from "../src/providers/papers/http";
import { answering, isolate, search } from "./helpers";

isolate();

for (const [id, sourceId] of [["iacr", "S2764847869"], ["citeseerx", "S4306400349"]] as const) {
	it(`${id} accepts only that repository's records and merges duplicate DOIs`, async () => {
		const doi = "10.1234/record";
		const work = { display_name: "A paper", doi, locations: [{ source: { id: `https://openalex.org/${sourceId}` } }] };
		const fetch = answering(() => Response.json({ results: [work, work, { display_name: "Other", doi: "10.1234/other", locations: [] }] }));
		const response = await search(id, fetch, { query: "retrieval after:2020-01-01", keys: { openalex: "oa-test", core: "not-for-openalex" } });
		const { url } = fetch.calls[0]!;
		expect(url.searchParams.get("filter")).toContain(`locations.source.id:${sourceId}`);
		expect(url.searchParams.get("filter")).toContain("from_publication_date:2020-01-01");
		expect(url.searchParams.get("api_key")).toBe("oa-test");
		expect(response.sources.map(s => s.url)).toEqual([`https://doi.org/${doi}`]);
	});
}

it("cancels a queued index request without delaying other pools", async () => {
	const stop = new AbortController();
	await waitForPaperSlot("test", 60_000, stop.signal);
	const blocked = waitForPaperSlot("test", 60_000, stop.signal);
	await waitForPaperSlot("other", 60_000, stop.signal);
	stop.abort();
	await expect(blocked).rejects.toMatchObject({ name: "AbortError" });
});
