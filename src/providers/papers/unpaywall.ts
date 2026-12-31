/**
 * Unpaywall enrichment: fills the open-access copy of merged works that carry
 * a DOI but no PDF link.
 *
 * Direct v2 requests require an email. OpenAlex supplies OA links from the
 * same dataset without one. A failed enrichment never fails the search.
 * Docs: https://unpaywall.org/products/api
 */
import type { FetchImpl } from "../../search/types";
import { withHardTimeout } from "../../search/utils";
import { getJson, userAgent } from "./http";
import type { MergedPaper } from "./merge";

const API_URL = "https://api.unpaywall.org/v2";
const DEFAULT_MAX_LOOKUPS = 10;
/** Per-lookup cap; Unpaywall answers DOI lookups in well under a second. */
const LOOKUP_TIMEOUT_MS = 5_000;

interface OaLocation {
	url_for_pdf?: string | null;
	url_for_landing_page?: string | null;
}

interface UnpaywallRecord {
	is_oa?: boolean | null;
	best_oa_location?: OaLocation | null;
}

interface UnpaywallOptions {
	fetch: FetchImpl;
	signal?: AbortSignal;
	/** Contact address Unpaywall requires on every call. */
	email: string;
	/** Lookups per batch, taken in entry order; default 10. */
	maxLookups?: number;
}

/** Preserve the distinction between an open landing page and a downloadable PDF. */
async function lookup(doi: string, options: UnpaywallOptions): Promise<OaLocation | undefined> {
	const path = doi.toLowerCase().split("/").map(encodeURIComponent).join("/");
	const url = `${API_URL}/${path}?email=${encodeURIComponent(options.email)}`;
	const context = { fetch: options.fetch, signal: withHardTimeout(options.signal, LOOKUP_TIMEOUT_MS) };
	const record = await getJson<UnpaywallRecord>("Unpaywall", url, context, { "User-Agent": userAgent(options.email) });
	return record?.is_oa ? record.best_oa_location ?? undefined : undefined;
}

/**
 * Fill missing open-access links from Unpaywall's best
 * open-access location, looking up at most `maxLookups` entries in parallel.
 * Never rejects; resolves to the number of entries enriched.
 */
export async function enrichWithUnpaywall(entries: MergedPaper[], options: UnpaywallOptions): Promise<number> {
	const pending = entries
		.filter(entry => entry.paper.doi && !entry.paper.pdfUrl && !entry.paper.oaUrl)
		.slice(0, options.maxLookups ?? DEFAULT_MAX_LOOKUPS);
	const outcomes = await Promise.allSettled(
		pending.map(async entry => {
			const location = await lookup(entry.paper.doi!, options);
			if (location?.url_for_pdf) entry.paper.pdfUrl = location.url_for_pdf;
			else if (location?.url_for_landing_page) entry.paper.oaUrl = location.url_for_landing_page;
			else return false;
			return true;
		}),
	);
	return outcomes.filter(outcome => outcome.status === "fulfilled" && outcome.value).length;
}
