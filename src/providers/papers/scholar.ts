/**
 * Google Scholar adapter via SerpApi, called with the user's own key.
 *
 * Scholar's coverage reaches books, theses, and preprint mirrors the other
 * indexes miss, but its records are thin: no DOI field, a byline summary in
 * place of structured venue and date, and a query-biased snippet in place of
 * an abstract. Entries therefore merge on title + year unless the landing
 * link or byline names a DOI or arXiv id.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { SearchProviderError } from "../../search/types";
import { requestSerpApi, serpApiRecords } from "../serpapi";
import {
	cleanText,
	count,
	dayBefore,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
} from "./types";

const LABEL = "Google Scholar";
const NO_KEY = "no SerpApi key configured";
/** SerpApi's `num` ceiling for the `google_scholar` engine. */
const MAX_RESULTS = 20;
const MAX_AUTHORS = 10;
/** Snippets are fragments; capped so one never outweighs an index's real abstract in the merge. */
const MAX_SNIPPET_CHARS = 400;

const YEAR = /(?:^|\D)((?:1[5-9]|20)\d{2})(?!\d)/g;
const BYLINE_ARXIV = /\barXiv:(\d{4}\.\d{4,5})/i;
const HOST = /^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i;
/** DOI in a publisher landing path (`/doi/abs/10.1145/…`) or a doi.org link. */
const LINK_DOI = /(?:\/doi\/(?:abs\/|full\/|pdf\/|epdf\/)?|\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[^?#\s]+)/i;

/**
 * Venue and year from Scholar's byline, `Authors - Venue, Year - host`, where
 * venue, year, and host may each be missing. The venue is dropped when
 * Scholar truncated it (`… of the 2025 Conference on …`).
 */
function parseByline(summary: string | undefined): { venue?: string; year?: string } {
	const parts = summary?.split(" - ").map(part => part.trim()) ?? [];
	if (parts.length > 1 && HOST.test(parts[parts.length - 1])) parts.pop();
	if (parts.length < 2) return {};
	const middle = parts.slice(1).join(" - ");
	const year = [...middle.matchAll(YEAR)].at(-1)?.[1];
	const venue = middle.replace(/,?\s*\d{4}$/, "").trim();
	return { year, venue: venue && !venue.includes("…") ? venue : undefined };
}

function linkDoi(link: string | undefined): string | undefined {
	const match = link?.match(LINK_DOI);
	return match ? normalizeDoi(match[1].replace(/\/(?:full|abstract|pdf)$/i, "")) : undefined;
}

function toPaper(result: Record<string, unknown>): Paper | undefined {
	const title = cleanText(result.title, 400);
	if (!title) return undefined;
	const link = typeof result.link === "string" && /^https?:\/\//i.test(result.link) ? result.link : undefined;
	const publication = asRecord(result.publication_info);
	const summary = cleanText(publication?.summary, 400);
	const { venue, year } = parseByline(summary);
	const doi = linkDoi(link);
	const pdf = serpApiRecords(result.resources).find(
		resource => resource.file_format === "PDF" && typeof resource.link === "string",
	)?.link as string | undefined;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(link) ?? normalizeArxivId(doi) ?? normalizeArxivId(summary?.match(BYLINE_ARXIV)?.[1]),
		url: link,
		// `type: "Pdf"` marks a result whose main link is itself the PDF.
		pdfUrl: pdf ?? (result.type === "Pdf" ? link : undefined),
		abstract: cleanText(result.snippet, MAX_SNIPPET_CHARS),
		authors: serpApiRecords(publication?.authors)
			.slice(0, MAX_AUTHORS)
			.flatMap(author => cleanText(author.name, 100) ?? []),
		venue,
		published: year,
		citations: count(asRecord(asRecord(result.inline_links)?.cited_by)?.total),
	};
}

/**
 * Keyword searches only. Scholar has no DOI or arXiv lookup, and its
 * citation hops key on Scholar cluster ids no directive operand carries; a
 * keyword search standing in for either would answer a different question.
 */
function unsupported(query: PaperQuery, apiKeys?: ReadonlySet<string>): string | undefined {
	if (query.doi) return "DOI lookups need a DOI-keyed index";
	if (query.cites || query.refs) return "citation hops need a Scholar cluster id";
	if (!apiKeys?.has("serpapi")) return NO_KEY;
	return undefined;
}

/**
 * # Errors
 * {@link SearchProviderError} tagged `papers`: 401 without a key, before any
 * request, otherwise as {@link requestSerpApi}; aborts propagate.
 */
async function search(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	if (!context.apiKey) throw new SearchProviderError("papers", `${LABEL}: ${NO_KEY}`, 401);
	const reply = await requestSerpApi(context.apiKey, {
		engine: "google_scholar",
		query: {
			q: query.text,
			hl: "en",
			num: Math.min(query.limit, MAX_RESULTS),
			// Scholar filters by year only, so the bounds widen to whole years.
			as_ylo: query.after?.slice(0, 4),
			as_yhi: query.before && dayBefore(query.before).slice(0, 4),
		},
		provider: "papers",
		signal: context.signal,
		fetch: context.fetch,
	});
	return serpApiRecords(reply.organic_results).flatMap(result => toPaper(result) ?? []);
}

export const googleScholarSource: PaperSource = {
	id: "scholar",
	label: LABEL,
	keyProvider: "serpapi",
	requiresKey: true,
	unsupported,
	search,
};
