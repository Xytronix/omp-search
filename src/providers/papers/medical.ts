/**
 * Life-science adapters: bibliographic metadata only.
 *
 * PubMed and PubMed Central go through NCBI E-utilities (ESearch for ids, then
 * one ESummary for all of them). Keyless use is limited to 3 requests/s per IP
 * address, an `ncbi` key raises that to 10/s; both databases share the budget.
 * ESummary carries no abstracts.
 * Docs: https://www.ncbi.nlm.nih.gov/books/NBK25499/
 *
 * bioRxiv and medRxiv have no keyword search of their own. Keywords go to
 * Europe PMC, narrowed to the server's preprints; exact DOIs go to the servers'
 * own details API, which lists every version.
 * Docs: https://api.biorxiv.org/ and https://europepmc.org/searchsyntax
 */
import { SearchProviderError } from "../../search/types";
import { getJson } from "./http";
import { paced } from "./paced";
import { cleanText, count, dayBefore, normalizeDoi, type Paper, type PaperSource, type SourceContext } from "./types";

const MAX_AUTHORS = 10;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/**
 * Plain keywords and quoted phrases. Brackets, colons, leading signs and
 * capitalized boolean words outside phrases are query syntax to NCBI or Europe
 * PMC, where `[Ca2+]` would name a field and a stray `)` would escape the
 * server filter; a backslash would escape a phrase's closing quote.
 */
function keywords(text: string): string {
	return text
		.replaceAll("\\", " ")
		.split(/("[^"]*")/)
		.map((part, index) =>
			index % 2 === 1
				? part
				: part
						.replace(/["()[\]{}:^~/]/g, " ")
						.replace(/(^|\s)[-+!]+/g, "$1")
						.replace(/\b(?:AND|OR|NOT)\b/g, word => word.toLowerCase()),
		)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
}

const EUTILS_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const NCBI_TOOL = "omp-search";
/** Just over the documented 3 and 10 requests per second. */
const NCBI_KEYLESS_INTERVAL_MS = 340;
const NCBI_KEYED_INTERVAL_MS = 105;

interface SearchAnswer {
	esearchresult?: { idlist?: string[] | null; ERROR?: string | null } | null;
	error?: unknown;
}

interface Summary {
	title?: string | null;
	authors?: { name?: string | null }[] | null;
	source?: string | null;
	fulljournalname?: string | null;
	pubdate?: string | null;
	epubdate?: string | null;
	articleids?: { idtype?: string | null; value?: string | null }[] | null;
	/** Set instead of the other fields when the id has no record. */
	error?: string | null;
}

interface SummaryAnswer {
	result?: Record<string, Summary | undefined> | null;
	error?: unknown;
}

interface NcbiDatabase {
	id: "pubmed" | "pmc";
	label: string;
	/** Field tag that matches a quoted DOI. */
	doiTag: string;
	/** Appended to every search term. */
	filter: string;
	/** ESearch sort order; absent where relevance is the default. */
	sort?: string;
	url(uid: string): string;
	oaUrl(uid: string, summary: Summary): string | undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** `YYYY`, `YYYY-MM` or `YYYY-MM-DD` from an NCBI date (`2024 May 14`, `2019 Nov-Dec`, `2010 Winter`). */
function ncbiDate(value: string | null | undefined): string | undefined {
	const match = value?.match(/^(\d{4})(?: ([A-Za-z]{3})(?: (\d{1,2})\b)?)?/);
	if (!match) return undefined;
	const month = MONTHS.indexOf(match[2]?.toLowerCase() ?? "") + 1;
	if (month === 0) return match[1];
	const date = `${match[1]}-${String(month).padStart(2, "0")}`;
	return match[3] ? `${date}-${match[3].padStart(2, "0")}` : date;
}

/** The earlier of the issue and electronic dates; the more precise one when they agree. */
function firstPublished(summary: Summary): string | undefined {
	const issue = ncbiDate(summary.pubdate);
	const electronic = ncbiDate(summary.epubdate);
	if (!issue || !electronic) return issue ?? electronic;
	if (issue.startsWith(electronic)) return issue;
	if (electronic.startsWith(issue)) return electronic;
	return issue < electronic ? issue : electronic;
}

function articleId(summary: Summary, type: string): string | undefined {
	return summary.articleids?.find(entry => entry.idtype === type)?.value ?? undefined;
}

function pmcUrl(uid: string): string {
	return `https://pmc.ncbi.nlm.nih.gov/articles/PMC${uid}/`;
}

/** PMC copy of a PubMed record, unless PMC still holds it back: `pmc-id: PMC1;embargo-date: 2027/01/01;`. */
function freePmcCopy(summary: Summary): string | undefined {
	const uid = articleId(summary, "pmc")?.match(/^PMC(\d+)$/)?.[1];
	if (!uid) return undefined;
	const embargo = articleId(summary, "pmcid")?.match(/embargo-date:\s*(\d{4})\/(\d{2})\/(\d{2})/);
	if (embargo && embargo.slice(1).join("-") > new Date().toISOString().slice(0, 10)) return undefined;
	return pmcUrl(uid);
}

/** One E-utilities call. NCBI takes its key in the URL, which transport errors can quote, so failures are redacted. */
async function eutils<T>(
	database: NcbiDatabase,
	utility: "esearch" | "esummary",
	fields: Record<string, string>,
	context: SourceContext,
): Promise<T | undefined> {
	const { apiKey, email } = context;
	const params = new URLSearchParams({ db: database.id, retmode: "json", tool: NCBI_TOOL, ...fields });
	if (email) params.set("email", email);
	if (apiKey) params.set("api_key", apiKey);
	try {
		return await getJson<T>(database.label, `${EUTILS_URL}/${utility}.fcgi?${params}`, context);
	} catch (error) {
		if (!apiKey || !(error instanceof Error) || !error.message.includes(apiKey)) throw error;
		throw new SearchProviderError(
			"papers",
			error.message.replaceAll(apiKey, "[redacted]"),
			error instanceof SearchProviderError ? error.status : undefined,
		);
	}
}

/** Failure for a 2xx answer that is not the documented shape, quoting the service's own message when it sent one. */
function badAnswer(label: string, message: unknown): SearchProviderError {
	const detail = cleanText(message, 200);
	return new SearchProviderError("papers", `${label} returned ${detail ? `an error: ${detail}` : "an unexpected answer"}`, 502);
}

function ncbiSource(database: NcbiDatabase): PaperSource {
	const { label } = database;
	const toPaper = (uid: string, summary: Summary): Paper | undefined => {
		const title = cleanText(summary.title, 400)?.replace(/\.$/, "");
		if (!title) return undefined;
		return {
			title,
			doi: normalizeDoi(articleId(summary, "doi")),
			url: database.url(uid),
			oaUrl: database.oaUrl(uid, summary),
			authors: (summary.authors ?? []).flatMap(author => cleanText(author.name, 100) ?? []).slice(0, MAX_AUTHORS),
			venue: cleanText(summary.fulljournalname, 200) ?? cleanText(summary.source, 200),
			published: firstPublished(summary),
		};
	};
	return {
		id: database.id,
		label,
		keyProvider: "ncbi",
		unsupported: query => {
			if (query.cites || query.refs) return "no citation hops by DOI";
			if (!query.doi && !WORD_CHARACTER.test(keywords(query.text))) return "needs keywords or a DOI";
			return undefined;
		},
		async search(query, context) {
			const ncbi = paced(context, "ncbi", context.apiKey ? NCBI_KEYED_INTERVAL_MS : NCBI_KEYLESS_INTERVAL_MS);
			const term = query.doi ? `"${query.doi}"[${database.doiTag}]` : `(${keywords(query.text)})`;
			const fields: Record<string, string> = { term: term + database.filter, retmax: String(query.limit) };
			if (database.sort) fields.sort = database.sort;
			if (!query.doi && (query.after || query.before)) {
				// ESearch ignores a one-sided range.
				fields.datetype = "pdat";
				fields.mindate = (query.after ?? "1000-01-01").replaceAll("-", "/");
				fields.maxdate = (query.before ? dayBefore(query.before) : "3000-12-31").replaceAll("-", "/");
			}
			const found = await eutils<SearchAnswer>(database, "esearch", fields, ncbi);
			const failed = found?.esearchresult?.ERROR ?? found?.error;
			const ids = found?.esearchresult?.idlist;
			if (failed || !Array.isArray(ids)) throw badAnswer(label, failed);
			if (ids.length === 0) return [];

			const uids = ids.map(id => id.replace(/^PMC/i, ""));
			const answer = await eutils<SummaryAnswer>(database, "esummary", { id: uids.join(",") }, ncbi);
			const summaries = uids.flatMap(uid => {
				const summary = answer?.result?.[uid];
				return summary && !summary.error ? [{ uid, summary }] : [];
			});
			if (summaries.length === 0) throw badAnswer(label, answer?.error);
			const papers = summaries.flatMap(({ uid, summary }) => toPaper(uid, summary) ?? []);
			// NCBI drops the quotes of a phrase it does not know and matches its words instead.
			return query.doi ? papers.filter(paper => paper.doi === query.doi) : papers;
		},
	};
}

const pubmedSource = ncbiSource({
	id: "pubmed",
	label: "PubMed",
	doiTag: "aid",
	filter: "",
	sort: "relevance",
	url: uid => `https://pubmed.ncbi.nlm.nih.gov/${uid}/`,
	oaUrl: (_uid, summary) => freePmcCopy(summary),
});

const pmcSource = ncbiSource({
	id: "pmc",
	label: "PubMed Central",
	doiTag: "lid",
	// PMC summaries do not mark embargoed articles, so leave them out: what remains is free to read.
	filter: ' NOT "pmc embargo"[filter]',
	url: pmcUrl,
	oaUrl: pmcUrl,
});

const EUROPE_PMC_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest/search";
const DETAILS_URL = "https://api.biorxiv.org/details";
/** Neither service publishes a limit; this only keeps parallel searches from bursting. */
const PREPRINT_INTERVAL_MS = 200;
/**
 * DOIs the two servers share, with an optional version: `10.1101/339747`,
 * `10.64898/2026.08.12.744382v2`. Cold Spring Harbor's journals use the first
 * prefix too, always with letters in the suffix (`10.1101/gr.1`).
 */
const PREPRINT_DOI = /^(10\.(?:1101|64898)\/\d+(?:\.\d+)*)(?:v(\d+))?$/;

interface PreprintHit {
	id?: string | null;
	source?: string | null;
	doi?: string | null;
	title?: string | null;
	authorString?: string | null;
	authorList?: { author?: { fullName?: string | null }[] | null } | null;
	/** Date of the first version; Europe PMC keeps it when a revision replaces the record. */
	firstPublicationDate?: string | null;
	versionNumber?: string | number | null;
	citedByCount?: number | null;
	abstractText?: string | null;
	bookOrReportDetails?: { publisher?: string | null } | null;
	fullTextUrlList?: {
		fullTextUrl?: { availabilityCode?: string | null; documentStyle?: string | null; url?: string | null }[] | null;
	} | null;
}

interface PreprintAnswer {
	resultList?: { result?: PreprintHit[] | null } | null;
	errMsg?: string | null;
}

/** One version of a preprint, as the servers' details API lists it. */
interface PreprintVersion {
	doi?: string | null;
	title?: string | null;
	/** `Surname, A.; Surname, B.` */
	authors?: string | null;
	date?: string | null;
	version?: string | null;
	type?: string | null;
	abstract?: string | null;
	server?: string | null;
}

interface DetailsAnswer {
	messages?: { status?: string | null }[] | null;
	collection?: PreprintVersion[] | null;
}

/** ISO date from the details API, which leaves some months and days unpadded (`2026-8-17`). */
function versionDate(version: PreprintVersion): string | undefined {
	const match = version.date?.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
	return match ? `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}` : undefined;
}

function preprintSource(id: "biorxiv" | "medrxiv", name: string): PaperSource {
	const fromHit = (hit: PreprintHit): Paper | undefined => {
		const title = cleanText(hit.title, 400)?.replace(/\.$/, "");
		if (!title || hit.source !== "PPR" || hit.bookOrReportDetails?.publisher?.trim().toLowerCase() !== id) {
			return undefined;
		}
		const listed = (hit.authorList?.author ?? []).flatMap(author => cleanText(author.fullName, 100) ?? []);
		const authors = listed.length > 0 ? listed : (hit.authorString?.replace(/\.$/, "").split(", ") ?? []);
		const pdf = hit.fullTextUrlList?.fullTextUrl?.find(
			link => link.documentStyle === "pdf" && (link.availabilityCode === "OA" || link.availabilityCode === "F"),
		);
		return {
			title,
			doi: normalizeDoi(hit.doi),
			url: hit.id ? `https://europepmc.org/article/PPR/${hit.id}` : undefined,
			pdfUrl: pdf?.url ?? undefined,
			abstract: cleanText(hit.abstractText),
			authors: authors.slice(0, MAX_AUTHORS),
			venue: hit.versionNumber ? `${name} (v${hit.versionNumber})` : name,
			published: hit.firstPublicationDate ?? undefined,
			citations: count(hit.citedByCount),
		};
	};

	/** The requested version, else the latest, dated by the first one. */
	const lookup = async (requested: string, context: SourceContext): Promise<Paper[]> => {
		const [, doi, wanted] = requested.match(PREPRINT_DOI) ?? [];
		if (!doi) return [];
		const data = await getJson<DetailsAnswer>(
			name,
			`${DETAILS_URL}/${id}/${doi}/na/json`,
			paced(context, "biorxiv", PREPRINT_INTERVAL_MS),
		);
		// Failures are HTTP 200 too; a DOI of the other server is also "no posts found".
		const status = data?.messages?.[0]?.status;
		if (status?.toLowerCase().startsWith("no posts found")) return [];
		if (status?.toLowerCase() !== "ok" || !Array.isArray(data?.collection)) throw badAnswer(name, status);
		const versions = data.collection
			.filter(entry => normalizeDoi(entry.doi) === doi && entry.server?.toLowerCase() === id)
			.sort((a, b) => Number(a.version) - Number(b.version));
		const chosen = wanted ? versions.find(entry => Number(entry.version) === Number(wanted)) : versions.at(-1);
		const title = cleanText(chosen?.title, 400);
		if (!chosen || !title) return [];
		const notes = [
			`v${chosen.version}`,
			versionDate(chosen),
			chosen.type?.trim().toLowerCase() === "withdrawn" ? "withdrawn" : undefined,
		];
		return [
			{
				title,
				doi,
				oaUrl: `https://www.${id}.org/content/${doi}v${chosen.version}`,
				abstract: cleanText(chosen.abstract),
				authors: (chosen.authors ?? "")
					.split(";")
					.flatMap(author => cleanText(author.split(",").reverse().join(" "), 100) ?? [])
					.slice(0, MAX_AUTHORS),
				venue: `${name} (${notes.filter(Boolean).join(", ")})`,
				published: versionDate(versions[0]),
			},
		];
	};

	return {
		id,
		label: name,
		unsupported: query => {
			if (query.cites || query.refs) return "no citation hops";
			if (query.doi) return PREPRINT_DOI.test(query.doi) ? undefined : "not a bioRxiv or medRxiv DOI";
			return WORD_CHARACTER.test(keywords(query.text)) ? undefined : "needs keywords or a DOI";
		},
		async search(query, context) {
			if (query.doi) return lookup(query.doi, context);
			const clauses = [`(${keywords(query.text)})`, "SRC:PPR", `PUBLISHER:"${name}"`];
			if (query.after || query.before) {
				const until = query.before ? dayBefore(query.before) : "3000-12-31";
				clauses.push(`FIRST_PDATE:[${query.after ?? "1000-01-01"} TO ${until}]`);
			}
			const params = new URLSearchParams({
				query: clauses.join(" AND "),
				format: "json",
				resultType: "core",
				pageSize: String(query.limit),
			});
			const label = `${name} (via Europe PMC)`;
			const data = await getJson<PreprintAnswer>(
				label,
				`${EUROPE_PMC_URL}?${params}`,
				paced(context, "europepmc", PREPRINT_INTERVAL_MS),
			);
			// A rejected search is HTTP 200 with `errMsg` and no result list.
			const hits = data?.resultList?.result;
			if (data?.errMsg || !Array.isArray(hits)) throw badAnswer(label, data?.errMsg);
			return hits.flatMap(hit => fromHit(hit) ?? []);
		},
	};
}

export const medicalSources: readonly PaperSource[] = [
	pubmedSource,
	pmcSource,
	preprintSource("biorxiv", "bioRxiv"),
	preprintSource("medrxiv", "medRxiv"),
];
