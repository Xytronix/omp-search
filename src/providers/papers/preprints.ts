/**
 * Preprint and computer-science adapters: arXiv, OpenReview and dblp.
 *
 * arXiv answers in Atom. Its terms allow one request every three seconds over a
 * single connection, so searches in this process take turns.
 * Docs: https://info.arxiv.org/help/api/user-manual.html, https://info.arxiv.org/help/api/tou.html
 *
 * OpenReview (API v2) serves notes only to logged-in clients: the `openreview`
 * credential is an access token from `POST /login`, valid for at most a week.
 * The account may see private notes, so only submissions and fields readable by
 * `everyone` are returned.
 * Docs: https://docs.openreview.net/reference/api-v2
 *
 * dblp is keyless; naming the application allows two requests per second. It
 * holds titles, authors and venues, but no abstracts, and dates by year only.
 * Docs: https://blog.dblp.org/2026/12/16/introducing-our-new-dedicated-home-for-automated-api-access-to-dblp/
 */
import { tryParseJson, untilAborted } from "@oh-my-pi/pi-utils";
import { type Element, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { SearchProviderError } from "../../search/types";
import { normalizeHttpUrl, normalizeSearchText, readLimitedText } from "../../search/utils";
import { getJson, userAgent, waitForPaperSlot } from "./http";
import {
	cleanText,
	dayBefore,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
} from "./types";

const MAX_AUTHORS = 10;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
/** Results requested when some will be filtered out here, because the index cannot apply the constraint itself. */
const MAX_CANDIDATES = 100;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** Send one request in `pool`'s next slot, never following a redirect. */
async function pacedFetch(
	context: SourceContext,
	pool: string,
	intervalMs: number,
	input: string | URL | Request,
	init?: RequestInit,
): Promise<Response> {
	await waitForPaperSlot(pool, intervalMs, context.signal);
	return context.fetch(input, { ...init, redirect: "error" });
}

/**
 * GET `url` once and return its body. arXiv and dblp both ask clients to back
 * off after a 429, so unlike `getJson` this never retries.
 */
async function getTextOnce(
	label: string,
	url: string,
	context: SourceContext,
	pool: string,
	intervalMs: number,
	accept: string,
): Promise<string> {
	const response = await pacedFetch(context, pool, intervalMs, url, {
		headers: { Accept: accept, "User-Agent": userAgent(context.email) },
		signal: context.signal,
	});
	if (response.ok) return readLimitedText(response, "papers", MAX_RESPONSE_BYTES);
	const body = await readLimitedText(response, "papers", MAX_ERROR_BYTES, true);
	// An Atom error feed gives its reason in `<summary>`; other markup is a generic error page.
	const reason = body.trimStart().startsWith("<") ? body.match(/<summary[^>]*>([^<]*)/)?.[1] : body;
	const detail = cleanText(reason, 200);
	throw new SearchProviderError(
		"papers",
		`${label} HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
		response.status,
	);
}

/** Whether `published` satisfies the query's bounds; a bare year matches when any part of it could. */
function inDateRange(published: string | undefined, query: PaperQuery): boolean {
	if (!query.after && !query.before) return true;
	if (!published) return false;
	const { length } = published;
	if (query.after && published < query.after.slice(0, length)) return false;
	return !query.before || published <= dayBefore(query.before).slice(0, length);
}

/** Quoted phrases and single words of a keyword query; pieces without a letter or digit are dropped. */
function queryPieces(text: string): { text: string; phrase: boolean }[] {
	return text
		.split(/"([^"]*)"/)
		.flatMap((part, index) =>
			index % 2 === 1 ? [{ text: part.trim(), phrase: true }] : part.split(/\s+/).map(word => ({ text: word, phrase: false })),
		)
		.filter(piece => WORD_CHARACTER.test(piece.text));
}

/* arXiv */

const ARXIV_API_URL = "https://export.arxiv.org/api/query";
const ARXIV_INTERVAL_MS = 3_100;
/** Open bounds for one-sided `submittedDate` ranges; arXiv opened in 1991. */
const ARXIV_EARLIEST = "19910101";
const ARXIV_LATEST = "29991231";

/** Settles once every arXiv search started so far has finished or given up. */
let arxivQueue: Promise<void> = Promise.resolve();

/** Run `request` after all earlier arXiv requests have completed, body included. */
async function inArxivTurn<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
	const previous = arxivQueue;
	const { promise: turn, resolve: endTurn } = Promise.withResolvers<void>();
	arxivQueue = previous.then(() => turn);
	try {
		await untilAborted(signal, previous);
		return await request();
	} finally {
		endTurn();
	}
}

/** The id an arXiv-minted DOI names, without the subject class old ids may carry (`math.gt/0309136`). */
function arxivIdOfDoi(doi: string): string | undefined {
	return normalizeArxivId(doi)?.replace(/\.[a-z]{2}(?=\/)/, "");
}

/**
 * Keywords as an arXiv query requiring every piece. Anything but a plain word is
 * quoted, which keeps the characters of arXiv's own query syntax literal.
 */
function arxivKeywords(text: string): string {
	return queryPieces(text)
		.filter(piece => piece.phrase || !/^(?:AND|OR|NOT|ANDNOT)$/.test(piece.text))
		.map(piece =>
			!piece.phrase && /^[\p{L}\p{N}]+$/u.test(piece.text) ? `all:${piece.text}` : `all:"${piece.text.replace(/[\\"]/g, " ")}"`,
		)
		.join(" AND ");
}

function arxivSearchQuery(query: PaperQuery): string {
	const keywords = arxivKeywords(query.text);
	if (!query.after && !query.before) return keywords;
	const from = query.after?.replaceAll("-", "") ?? ARXIV_EARLIEST;
	const to = query.before ? dayBefore(query.before).replaceAll("-", "") : ARXIV_LATEST;
	return `${keywords} AND submittedDate:[${from}0000 TO ${to}2359]`;
}

/** Children of `parent` named `name`, whatever their namespace prefix. */
function childrenNamed(parent: Element, name: string): Element[] {
	return parent.children.filter(child => child.localName.slice(child.localName.indexOf(":") + 1) === name);
}

/** Collapsed text of the first child named `name`. The parser has already decoded entities. */
function childText(parent: Element, name: string, max: number): string | undefined {
	return normalizeSearchText(childrenNamed(parent, name)[0]?.textContent)?.slice(0, max);
}

/**
 * Entries of an arXiv Atom feed.
 *
 * The parser never loads external entities or expands declared ones; a document
 * type, which arXiv does not send, is refused all the same.
 *
 * @throws {SearchProviderError} 502 for anything but a complete feed, 400 for arXiv's own error entry.
 */
function arxivEntries(xml: string): Element[] {
	const root = /<!(?:DOCTYPE|ENTITY)/i.test(xml) || !/<\/feed>\s*$/.test(xml) ? null : parseHTML(xml).document.documentElement;
	if (root?.localName !== "feed") throw new SearchProviderError("papers", "arXiv returned an invalid Atom feed", 502);
	const entries = childrenNamed(root, "entry");
	for (const entry of entries) {
		if (!childText(entry, "id", 200)?.includes("arxiv.org/api/errors")) continue;
		throw new SearchProviderError("papers", `arXiv: ${childText(entry, "summary", 200) ?? "query rejected"}`, 400);
	}
	return entries;
}

function arxivPaper(entry: Element): Paper | undefined {
	const title = childText(entry, "title", 400);
	const versioned = childText(entry, "id", 200)?.match(/\/abs\/(.+)$/)?.[1];
	const arxiv = normalizeArxivId(versioned);
	if (!title || !versioned || !arxiv) return undefined;
	const category = childrenNamed(entry, "primary_category")[0]?.getAttribute("term");
	const version = versioned.match(/v\d+$/)?.[0];
	const listing = ["arXiv", category, version].filter(Boolean).join(" ");
	const journal = childText(entry, "journal_ref", 200);
	const hasPdf = childrenNamed(entry, "link").some(link => link.getAttribute("title") === "pdf");
	return {
		title,
		// One field can list several DOIs, such as a paper and its erratum.
		doi: normalizeDoi(childText(entry, "doi", 400)?.split(" ")[0]),
		arxiv,
		url: `https://arxiv.org/abs/${versioned}`,
		pdfUrl: hasPdf ? `https://arxiv.org/pdf/${versioned}` : undefined,
		abstract: childText(entry, "summary", 1_000),
		authors: childrenNamed(entry, "author")
			.slice(0, MAX_AUTHORS)
			.flatMap(author => childText(author, "name", 100) ?? []),
		venue: journal ? `${journal} (${listing})` : listing,
		published: childText(entry, "published", 40)?.match(/^\d{4}-\d{2}-\d{2}/)?.[0],
	};
}

const arxivSource: PaperSource = {
	id: "arxiv",
	label: "arXiv",
	unsupported: query => {
		if (query.cites || query.refs) return "no citation hops";
		if (query.doi) return arxivIdOfDoi(query.doi) ? undefined : "only looks up arXiv DOIs (10.48550/arXiv.*)";
		return arxivKeywords(query.text) ? undefined : "no searchable keywords";
	},
	async search(query, context) {
		const id = query.doi && arxivIdOfDoi(query.doi);
		const params = new URLSearchParams(
			id
				? { id_list: id, max_results: "1" }
				: { search_query: arxivSearchQuery(query), start: "0", max_results: String(query.limit) },
		);
		const xml = await inArxivTurn(context.signal, () =>
			getTextOnce("arXiv", `${ARXIV_API_URL}?${params}`, context, "arxiv", ARXIV_INTERVAL_MS, "application/atom+xml"),
		);
		const papers = arxivEntries(xml).flatMap(entry => arxivPaper(entry) ?? []);
		if (id) return papers.filter(paper => paper.arxiv === id);
		return papers.filter(paper => inDateRange(paper.published, query)).slice(0, query.limit);
	},
};

/* OpenReview */

const OPENREVIEW_API_URL = "https://api2.openreview.net";
const OPENREVIEW_URL = "https://openreview.net";
/** OpenReview publishes no rate, only that parallel requests reach its limit sooner. */
const OPENREVIEW_INTERVAL_MS = 1_000;
const OPENREVIEW_MAX_TERM_CHARS = 1_000;

interface Note {
	id?: string;
	forum?: string;
	readers?: unknown;
	nonreaders?: unknown[] | null;
	externalIds?: string[] | null;
	content?: Record<string, { value?: unknown; readers?: unknown } | null | undefined> | null;
	/** Epoch milliseconds: published, made public, created, deleted. */
	pdate?: number | null;
	odate?: number | null;
	cdate?: number | null;
	ddate?: number | null;
}

function includesEveryone(readers: unknown): boolean {
	return Array.isArray(readers) && readers.includes("everyone");
}

/** A submission, not a reply, that anyone may read. */
function isPublicSubmission(note: Note): boolean {
	return note.id !== undefined && note.forum === note.id && !note.ddate && !note.nonreaders?.length && includesEveryone(note.readers);
}

/** A content field's value, unless the field has narrower readers than its note. */
function publicValue(note: Note, name: string): unknown {
	const field = note.content?.[name];
	return field && (field.readers == null || includesEveryone(field.readers)) ? field.value : undefined;
}

function openReviewPaper(note: Note): Paper | undefined {
	const title = cleanText(publicValue(note, "title"), 400);
	if (!title || !note.id) return undefined;
	const externalId = (prefix: string) => note.externalIds?.find(id => id.startsWith(prefix))?.slice(prefix.length);
	const doi = normalizeDoi(externalId("doi:"));
	const authors = publicValue(note, "authors");
	const pdf = publicValue(note, "pdf");
	const date = note.pdate ?? note.odate ?? note.cdate;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(externalId("arxiv:")) ?? normalizeArxivId(doi),
		url: `${OPENREVIEW_URL}/forum?id=${encodeURIComponent(note.id)}`,
		pdfUrl:
			typeof pdf === "string" && pdf.startsWith("/pdf")
				? `${OPENREVIEW_URL}/pdf?id=${encodeURIComponent(note.id)}`
				: normalizeHttpUrl(pdf),
		abstract: cleanText(publicValue(note, "abstract")),
		authors: Array.isArray(authors) ? authors.slice(0, MAX_AUTHORS).flatMap(name => cleanText(name, 100) ?? []) : [],
		venue: cleanText(publicValue(note, "venue"), 200),
		published: date ? new Date(date).toISOString().slice(0, 10) : undefined,
	};
}

async function openReviewNotes(path: string, params: URLSearchParams, context: SourceContext): Promise<Note[]> {
	if (!context.apiKey) throw new SearchProviderError("papers", "OpenReview needs an access token", 401);
	const paced: SourceContext = {
		...context,
		fetch: (input, init) => pacedFetch(context, "openreview", OPENREVIEW_INTERVAL_MS, input, init),
	};
	let data: { notes?: Note[] } | undefined;
	try {
		data = await getJson<{ notes?: Note[] }>("OpenReview", `${OPENREVIEW_API_URL}${path}?${params}`, paced, {
			Authorization: `Bearer ${context.apiKey}`,
			"User-Agent": userAgent(context.email),
		});
	} catch (error) {
		// Keep the status, which the credential layer reads, but not a body that could name the account or token.
		const status = error instanceof SearchProviderError ? error.message.match(/^OpenReview HTTP (\d+)/)?.[1] : undefined;
		if (!status) throw error;
		const hint = status === "401" || status === "403" ? ": token rejected or expired" : "";
		throw new SearchProviderError("papers", `OpenReview HTTP ${status}${hint}`, Number(status));
	}
	if (data && !Array.isArray(data.notes)) {
		throw new SearchProviderError("papers", "OpenReview returned an unexpected answer", 502);
	}
	return (data?.notes ?? []).filter(isPublicSubmission);
}

const openReviewSource: PaperSource = {
	id: "openreview",
	label: "OpenReview",
	keyProvider: "openreview",
	requiresKey: true,
	unsupported: (query, apiKeys) => {
		if (!apiKeys?.has("openreview")) return "needs an OpenReview access token";
		if (query.cites || query.refs) return "no citation hops";
		if (query.doi) return undefined;
		if (!WORD_CHARACTER.test(query.text)) return "no searchable keywords";
		return query.text.length > OPENREVIEW_MAX_TERM_CHARS
			? `query is longer than ${OPENREVIEW_MAX_TERM_CHARS} characters`
			: undefined;
	},
	async search(query, context) {
		if (query.doi) {
			// Finds only submissions whose venue registered the identifier.
			const arxiv = arxivIdOfDoi(query.doi);
			const externalId = arxiv ? `arxiv:${arxiv}` : `doi:${query.doi}`;
			const notes = await openReviewNotes("/notes", new URLSearchParams({ externalId, limit: "1" }), context);
			return notes
				.flatMap(note => openReviewPaper(note) ?? [])
				.filter(paper => (arxiv ? paper.arxiv === arxiv : paper.doi === query.doi));
		}
		const bounded = query.after || query.before;
		const params = new URLSearchParams({
			term: query.text,
			content: "all",
			source: "forum",
			limit: String(bounded ? MAX_CANDIDATES : Math.min(query.limit * 2, MAX_CANDIDATES)),
		});
		return (await openReviewNotes("/notes/search", params, context))
			.flatMap(note => openReviewPaper(note) ?? [])
			.filter(paper => inDateRange(paper.published, query))
			.slice(0, query.limit);
	},
};

/* dblp */

const DBLP_SEARCH_URL = "https://api.dblp.org/v1/search/publ/api";
/** `<name>_<version>`, the form dblp asks applications to identify themselves in. */
const DBLP_APP = "omp-search_0.2.0";
const DBLP_INTERVAL_MS = 500;

/** dblp's JSON is converted XML: a repeatable element is a list only when it repeats. */
type OneOrMany<T> = T | T[] | null | undefined;

interface DblpInfo {
	title?: string;
	authors?: { author?: OneOrMany<{ text?: string }> } | null;
	venue?: OneOrMany<string>;
	year?: string;
	access?: string;
	doi?: string;
	ee?: OneOrMany<string>;
	url?: string;
}

interface DblpAnswer {
	result?: { hits?: { hit?: OneOrMany<{ info?: DblpInfo }> } };
}

function list<T>(value: OneOrMany<T>): T[] {
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

/** Lower-cased words separated by single spaces, for comparing text across punctuation and accents. */
function words(text: string): string {
	return text
		.normalize("NFKD")
		.toLowerCase()
		.replace(/\p{M}+/gu, "")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** Keywords without dblp's operators (`|`, `$`, `field:`). dblp requires every word, each matching as a prefix. */
function dblpKeywords(text: string): string {
	return text.replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

function dblpPaper(info: DblpInfo): Paper | undefined {
	const title = cleanText(info.title, 400)?.replace(/\.$/, "");
	if (!title) return undefined;
	const links = list(info.ee).flatMap(link => normalizeHttpUrl(link) ?? []);
	const doi = [info.doi, ...links].map(value => normalizeDoi(value)).find(Boolean);
	return {
		title,
		doi,
		// Normalized first, because a doi.org link is not an arXiv id by itself.
		arxiv: normalizeArxivId(doi) ?? links.map(link => normalizeArxivId(link)).find(Boolean),
		url: normalizeHttpUrl(info.url),
		oaUrl: info.access === "open" ? links[0] : undefined,
		// A four-digit suffix tells namesakes apart ("Meng Xi 0002").
		authors: list(info.authors?.author)
			.slice(0, MAX_AUTHORS)
			.flatMap(author => cleanText(author.text, 100)?.replace(/ \d{4}$/, "") ?? []),
		venue: cleanText(list(info.venue).join(", "), 200),
		published: info.year?.match(/^\d{4}$/)?.[0],
	};
}

const dblpSource: PaperSource = {
	id: "dblp",
	label: "dblp",
	unsupported: query => {
		if (query.cites || query.refs) return "no citation hops";
		if (query.doi) return "no documented DOI lookup";
		return dblpKeywords(query.text) ? undefined : "no searchable keywords";
	},
	async search(query, context) {
		// dblp reads a phrase as separate words and cannot filter by date, so both are applied to its hits.
		const phrases = queryPieces(query.text).flatMap(piece => (piece.phrase ? words(piece.text) : []));
		const filtered = phrases.length > 0 || query.after || query.before;
		const params = new URLSearchParams({
			q: dblpKeywords(query.text),
			format: "json",
			h: String(filtered ? MAX_CANDIDATES : query.limit),
			c: "0",
			app: DBLP_APP,
		});
		if (context.email) params.set("email", context.email);
		const body = await getTextOnce("dblp", `${DBLP_SEARCH_URL}?${params}`, context, "dblp", DBLP_INTERVAL_MS, "application/json");
		const hits = tryParseJson<DblpAnswer>(body)?.result?.hits;
		if (!hits) throw new SearchProviderError("papers", "dblp returned an unexpected answer", 502);
		return list(hits.hit)
			.flatMap(hit => (hit.info && dblpPaper(hit.info)) ?? [])
			.filter(paper => {
				if (!inDateRange(paper.published, query)) return false;
				const fields = [paper.title, paper.venue ?? "", ...paper.authors].map(field => ` ${words(field)} `);
				return phrases.every(phrase => fields.some(field => field.includes(` ${phrase} `)));
			})
			.slice(0, query.limit);
	},
};

export const preprintsSources: readonly PaperSource[] = [arxivSource, openReviewSource, dblpSource];
