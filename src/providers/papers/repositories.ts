/**
 * Open repository adapters: Zenodo, the OpenAIRE Graph, DOAJ and HAL.
 *
 * Each asks only its own index for one page of metadata. Full text is linked,
 * never fetched, and only where the index marks the work as open.
 *
 * - Zenodo (CC0 metadata): 30 searches a minute with or without a `zenodo`
 *   token, which only raises the page size.
 *   https://developers.zenodo.org/#records, https://help.zenodo.org/guides/search/
 * - OpenAIRE Graph v3 (CC BY, so its label names the source and license on
 *   every result): 60 requests an hour, or 7200 with an `openaire` access
 *   token. Personal tokens expire after an hour.
 *   https://graph.openaire.eu/docs/apis/graph-api/research-products/filtering
 * - DOAJ articles: keyless, two requests a second. https://doaj.org/api/v4/docs
 * - HAL (CC0 metadata, source to be cited): keyless.
 *   https://api.archives-ouvertes.fr/docs/search
 */
import { SearchProviderError } from "../../search/types";
import { normalizeHttpUrl } from "../../search/utils";
import { getJson, userAgent } from "./http";
import { paced } from "./paced";
import {
	cleanText,
	count,
	dayBefore,
	withinDates,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
} from "./types";

const MAX_AUTHORS = 10;

function headers(context: SourceContext, bearer?: string): Record<string, string> {
	const result: Record<string, string> = { "User-Agent": userAgent(context.email) };
	if (bearer) result.Authorization = `Bearer ${bearer}`;
	return result;
}

/** The record list of an answer; an answer without one is a failure, not zero results. */
function rows<T>(label: string, list: T[] | null | undefined): T[] {
	if (!Array.isArray(list)) throw new SearchProviderError("papers", `${label} returned an unexpected response`, 502);
	return list;
}

/**
 * Keywords and quoted phrases as Lucene-safe terms. All four indexes parse
 * Lucene-style syntax, so operator characters become spaces, and the boolean
 * keywords are dropped outside phrases.
 */
function searchTerms(text: string): string[] {
	return text.split(/("[^"]*")/).flatMap((part, index) => {
		const plain = part.replace(/[+\-!(){}[\]^"~*?:\\/&|<>=]/g, " ");
		const words = plain.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
		if (index % 2 === 1) return words.length > 0 ? [`"${words.join(" ")}"`] : [];
		return words.filter(word => !/^(?:AND|OR|NOT)$/.test(word));
	});
}

/** `value` as a quoted Lucene phrase. */
function quoted(value: string): string {
	return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

function isCalendarDate(date: string): boolean {
	const time = Date.parse(`${date}T00:00:00Z`);
	return !Number.isNaN(time) && new Date(time).toISOString().startsWith(date);
}

function unsupported(query: PaperQuery): string | undefined {
	if (query.cites || query.refs) return "no citation hops";
	if (query.doi) return undefined;
	for (const date of [query.after, query.before]) {
		if (date && !isCalendarDate(date)) return `${date} is not a calendar date`;
	}
	if (query.after && query.before && query.after >= query.before) return "the date range is empty";
	return searchTerms(query.text).length > 0 ? undefined : "no searchable keywords";
}

/** The valid leading `YYYY[-MM[-DD]]` of an index date. */
function publishedDate(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.match(/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?(?!\d)/)?.[0];
}

function isPdfUrl(url: string): boolean {
	return new URL(url).pathname.toLowerCase().endsWith(".pdf");
}

// Zenodo

const ZENODO_URL = "https://zenodo.org/api/records";
const ZENODO_INTERVAL_MS = 2_000;
const ZENODO_ANONYMOUS_PAGE = 25;
const ZENODO_TOKEN_PAGE = 100;

interface ZenodoRecord {
	id?: number | null;
	doi?: string | null;
	conceptdoi?: string | null;
	metadata?: {
		title?: string | null;
		description?: string | null;
		publication_date?: string | null;
		access_right?: string | null;
		creators?: { name?: string | null }[] | null;
		journal?: { title?: string | null } | null;
		relations?: { version?: { is_last?: boolean | null }[] | null } | null;
	} | null;
	links?: { self_html?: string | null } | null;
	files?: { key?: string | null; links?: { self?: string | null } | null }[] | null;
}

function zenodoPaper(record: ZenodoRecord): Paper | undefined {
	const metadata = record.metadata;
	const title = cleanText(metadata?.title, 400);
	if (!title) return undefined;
	const doi = normalizeDoi(record.doi);
	const url = normalizeHttpUrl(record.links?.self_html) ?? (record.id ? `https://zenodo.org/records/${record.id}` : undefined);
	const open = metadata?.access_right === "open";
	const pdf = open ? record.files?.find(file => file.key?.toLowerCase().endsWith(".pdf")) : undefined;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi),
		url,
		pdfUrl: normalizeHttpUrl(pdf?.links?.self),
		oaUrl: open ? url : undefined,
		abstract: cleanText(metadata?.description),
		authors: (metadata?.creators ?? []).slice(0, MAX_AUTHORS).flatMap(creator => cleanText(creator.name, 100) ?? []),
		venue: cleanText(metadata?.journal?.title, 200),
		published: publishedDate(metadata?.publication_date),
	};
}

/** Zenodo joins bare words with OR, so the terms are AND-ed explicitly. */
function zenodoQuery(query: PaperQuery): string {
	const clauses = [...searchTerms(query.text), "resource_type.type:publication"];
	if (query.after || query.before) {
		const upper = query.before ? `${query.before}}` : "*]";
		clauses.push(`metadata.publication_date:[${query.after ?? "*"} TO ${upper}`);
	}
	return clauses.join(" AND ");
}

async function searchZenodo(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const { doi } = query;
	const maxPage = context.apiKey ? ZENODO_TOKEN_PAGE : ZENODO_ANONYMOUS_PAGE;
	const params = new URLSearchParams(
		doi
			? {
					// A concept DOI stands for every version; older versions are hidden unless asked for.
					q: `doi:${quoted(doi)} OR conceptdoi:${quoted(doi)}`,
					all_versions: "true",
					sort: "mostrecent",
					size: String(ZENODO_ANONYMOUS_PAGE),
				}
			: { q: zenodoQuery(query), sort: "bestmatch", size: String(Math.min(query.limit, maxPage)) },
	);
	const data = await getJson<{ hits?: { hits?: ZenodoRecord[] | null } | null }>(
		"Zenodo",
		`${ZENODO_URL}?${params}`,
		paced(context, "zenodo", ZENODO_INTERVAL_MS),
		headers(context, context.apiKey),
	);
	if (!data) return [];
	const records = rows("Zenodo", data.hits?.hits);
	if (!doi) return records.flatMap(record => zenodoPaper(record) ?? []);
	const versions = records.filter(record => normalizeDoi(record.conceptdoi) === doi);
	const record =
		records.find(candidate => normalizeDoi(candidate.doi) === doi) ??
		versions.find(version => version.metadata?.relations?.version?.[0]?.is_last) ??
		versions[0];
	const paper = record && zenodoPaper(record);
	return paper ? [{ ...paper, doi }] : [];
}

// OpenAIRE Graph

const OPENAIRE_URL = "https://api.openaire.eu/graph/v3/research-products";
const OPENAIRE_RECORD_URL = "https://explore.openaire.eu/search/publication";
const OPENAIRE_TOKEN_INTERVAL_MS = 500;
const OPENAIRE_ANONYMOUS_INTERVAL_MS = 1_000;
const OPENAIRE_ANONYMOUS_PER_HOUR = 60;
const HOUR_MS = 3_600_000;
/** Records carry every hosted copy and cannot be trimmed, so larger pages risk the response size cap. */
const OPENAIRE_MAX_PAGE = 20;
/** COAR code for open access. */
const OPEN_ACCESS = "c_abf2";

interface OpenAirePid {
	scheme?: string | null;
	value?: string | null;
}

interface OpenAireProduct {
	id?: string | null;
	mainTitle?: string | null;
	authors?: { fullName?: string | null }[] | null;
	publicationDate?: string | null;
	publisher?: string | null;
	descriptions?: (string | null)[] | null;
	container?: { name?: string | null } | null;
	pids?: OpenAirePid[] | null;
	indicators?: { citationImpact?: { citationCount?: number | null } | null } | null;
	instances?:
		| {
				pids?: OpenAirePid[] | null;
				alternateIdentifiers?: OpenAirePid[] | null;
				accessRight?: { code?: string | null } | null;
				urls?: (string | null)[] | null;
		  }[]
		| null;
}

/**
 * Send times of this process's anonymous requests in the last hour. Spacing 60
 * requests an hour evenly would hold a search for up to a minute, past every
 * search deadline, so the hourly allowance is counted and refused when spent.
 */
let anonymousRequests: number[] = [];

/** Forget earlier anonymous OpenAIRE requests, so tests do not share an allowance. */
export function resetOpenAireAllowanceForTests(): void {
	anonymousRequests = [];
}

function claimAnonymousRequest(): void {
	const now = Date.now();
	anonymousRequests = anonymousRequests.filter(sent => now - sent < HOUR_MS);
	if (anonymousRequests.length >= OPENAIRE_ANONYMOUS_PER_HOUR) {
		const minutes = Math.ceil((anonymousRequests[0] + HOUR_MS - now) / 60_000);
		throw new SearchProviderError(
			"papers",
			`OpenAIRE allows ${OPENAIRE_ANONYMOUS_PER_HOUR} requests an hour without an access token; next one in ${minutes} min`,
			429,
		);
	}
	anonymousRequests.push(now);
}

/** Anonymous transport: the first attempt is already claimed, a retry counts as one more. */
function anonymousOpenAire(context: SourceContext): SourceContext {
	const { fetch } = context;
	let attempts = 0;
	const counted: SourceContext = {
		...context,
		fetch: (input, init) => {
			if (attempts++ > 0) anonymousRequests.push(Date.now());
			return fetch(input, init);
		},
	};
	return paced(counted, "openaire-anonymous", OPENAIRE_ANONYMOUS_INTERVAL_MS);
}

/** Every DOI of a deduplicated record, the record's own before those of its copies. */
function openAireDois(product: OpenAireProduct): string[] {
	const copies = (product.instances ?? []).flatMap(copy => [...(copy.pids ?? []), ...(copy.alternateIdentifiers ?? [])]);
	return [...(product.pids ?? []), ...copies].flatMap(pid =>
		pid.scheme?.toLowerCase() === "doi" ? (normalizeDoi(pid.value) ?? []) : [],
	);
}

function openAirePaper(product: OpenAireProduct, wantedDoi?: string): Paper | undefined {
	const title = cleanText(product.mainTitle, 400);
	if (!title) return undefined;
	const dois = openAireDois(product);
	const arxivPid = product.pids?.find(pid => pid.scheme?.toLowerCase() === "arxiv");
	const instances = product.instances ?? [];
	const links = (copies: typeof instances) => copies.flatMap(copy => (copy.urls ?? []).flatMap(url => normalizeHttpUrl(url) ?? []));
	const openLinks = links(instances.filter(copy => copy.accessRight?.code === OPEN_ACCESS));
	// Copies add stubs such as "International audience" as descriptions of their own.
	const description = (product.descriptions ?? []).reduce<string>(
		(longest, text) => (text && text.length > longest.length ? text : longest),
		"",
	);
	return {
		title,
		// A merged record can hold both the preprint's and the published DOI.
		doi: wantedDoi ?? dois.find(doi => !normalizeArxivId(doi)) ?? dois[0],
		arxiv: normalizeArxivId(arxivPid?.value) ?? dois.map(normalizeArxivId).find(Boolean),
		url: links(instances)[0] ?? (product.id ? `${OPENAIRE_RECORD_URL}?articleId=${encodeURIComponent(product.id)}` : undefined),
		pdfUrl: openLinks.find(isPdfUrl),
		oaUrl: openLinks.find(url => !isPdfUrl(url)),
		abstract: cleanText(description),
		authors: (product.authors ?? []).slice(0, MAX_AUTHORS).flatMap(author => cleanText(author.fullName, 100) ?? []),
		venue: cleanText(product.container?.name ?? product.publisher, 200),
		published: publishedDate(product.publicationDate),
		citations: count(product.indicators?.citationImpact?.citationCount),
	};
}

async function searchOpenAire(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const { doi } = query;
	const params = new URLSearchParams({ pageSize: String(Math.min(query.limit, OPENAIRE_MAX_PAGE)) });
	if (doi) {
		// Unquoted, the parentheses of a DOI are parsed as grouping and match nothing.
		params.set("pid", quoted(doi));
	} else {
		params.set("search", searchTerms(query.text).join(" "));
		params.set("type", "publication");
		if (query.after) params.set("fromPublicationDate", query.after);
		if (query.before) params.set("toPublicationDate", dayBefore(query.before));
	}
	if (!context.apiKey) claimAnonymousRequest();
	const data = await getJson<{ results?: OpenAireProduct[] | null }>(
		"OpenAIRE",
		`${OPENAIRE_URL}?${params}`,
		context.apiKey ? paced(context, "openaire-token", OPENAIRE_TOKEN_INTERVAL_MS) : anonymousOpenAire(context),
		headers(context, context.apiKey),
	);
	if (!data) return [];
	const products = rows("OpenAIRE", data.results);
	const wanted = doi ? products.filter(product => openAireDois(product).includes(doi)) : products;
	return wanted.flatMap(product => openAirePaper(product, doi) ?? []);
}

// DOAJ

const DOAJ_URL = "https://doaj.org/api/v4/search/articles";
const DOAJ_INTERVAL_MS = 500;
const DOAJ_MAX_PAGE = 50;

interface DoajArticle {
	id?: string | null;
	bibjson?: {
		title?: string | null;
		abstract?: string | null;
		year?: string | null;
		month?: string | null;
		author?: { name?: string | null }[] | null;
		identifier?: { type?: string | null; id?: string | null }[] | null;
		journal?: { title?: string | null } | null;
		link?: { type?: string | null; url?: string | null; content_type?: string | null }[] | null;
	} | null;
}

function doajPaper({ id, bibjson }: DoajArticle): Paper | undefined {
	const title = cleanText(bibjson?.title, 400);
	if (!title) return undefined;
	const doi = normalizeDoi(bibjson?.identifier?.find(entry => entry.type?.toLowerCase() === "doi")?.id);
	const link = bibjson?.link?.find(entry => entry.type?.toLowerCase() === "fulltext");
	const fullText = normalizeHttpUrl(link?.url);
	const isPdf = fullText !== undefined && (/pdf/i.test(link?.content_type ?? "") || isPdfUrl(fullText));
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi),
		url: id ? `https://doaj.org/article/${encodeURIComponent(id)}` : fullText,
		pdfUrl: isPdf ? fullText : undefined,
		oaUrl: isPdf ? undefined : fullText,
		abstract: cleanText(bibjson?.abstract),
		authors: (bibjson?.author ?? []).slice(0, MAX_AUTHORS).flatMap(author => cleanText(author.name, 100) ?? []),
		venue: cleanText(bibjson?.journal?.title, 200),
		published: publishedDate(
			bibjson?.month ? `${bibjson.year}-${String(bibjson.month).padStart(2, "0")}` : String(bibjson?.year),
		),
	};
}

/** DOAJ indexes the year alone, and refuses `*`, so ranges cover whole years with explicit ends. */
function doajQuery(query: PaperQuery): string {
	// Slashes stay escaped, as documented: a DOI must not turn into URL path segments of its own.
	if (query.doi) return `doi:${quoted(query.doi).replaceAll("/", "\\/")}`;
	const text = searchTerms(query.text).join(" AND ");
	if (!query.after && !query.before) return text;
	const from = query.after?.slice(0, 4) ?? "1000";
	const to = query.before ? dayBefore(query.before).slice(0, 4) : "9999";
	return `${text} AND bibjson.year:[${from} TO ${to}]`;
}

async function searchDoaj(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const { doi } = query;
	// Months are checked here, so a dated search asks for spare rows.
	const dated = !doi && (query.after || query.before);
	const pageSize = dated ? DOAJ_MAX_PAGE : Math.min(query.limit, DOAJ_MAX_PAGE);
	const path = encodeURIComponent(doajQuery(query)).replaceAll("%2F", "/");
	const data = await getJson<{ results?: DoajArticle[] | null }>(
		"DOAJ",
		`${DOAJ_URL}/${path}?pageSize=${pageSize}`,
		paced(context, "doaj", DOAJ_INTERVAL_MS),
		headers(context),
	);
	if (!data) return [];
	const papers = rows("DOAJ", data.results).flatMap(article => doajPaper(article) ?? []);
	if (doi) return papers.filter(paper => paper.doi === doi);
	return dated ? papers.filter(paper => withinDates(paper.published, query)).slice(0, query.limit) : papers;
}

// HAL

const HAL_URL = "https://api.archives-ouvertes.fr/search/";
const HAL_INTERVAL_MS = 500;
const HAL_FIELDS = [
	"halId_s",
	"uri_s",
	"title_s",
	"abstract_s",
	"authFullName_s",
	"doiId_s",
	"arxivId_s",
	"producedDate_s",
	"journalTitle_s",
	"conferenceTitle_s",
	"bookTitle_s",
	"openAccess_bool",
	"fileMain_s",
].join(",");
/** Deposits that are not papers. HAL files software registrations as patents. */
const HAL_NOT_PAPERS = "-docType_s:(IMG OR VIDEO OR SON OR MAP OR SOFTWARE OR PATENT)";

/** Solr returns a field as a value or a list depending on the record. */
type HalField = string | string[] | null;

interface HalDocument {
	halId_s?: HalField;
	uri_s?: HalField;
	title_s?: HalField;
	abstract_s?: HalField;
	authFullName_s?: HalField;
	doiId_s?: HalField;
	arxivId_s?: HalField;
	producedDate_s?: HalField;
	journalTitle_s?: HalField;
	conferenceTitle_s?: HalField;
	bookTitle_s?: HalField;
	openAccess_bool?: boolean | null;
	fileMain_s?: HalField;
}

function first(field: HalField | undefined): string | undefined {
	return (Array.isArray(field) ? field[0] : field) ?? undefined;
}

function halPaper(document: HalDocument): Paper | undefined {
	const title = cleanText(first(document.title_s), 400);
	if (!title) return undefined;
	const doi = normalizeDoi(first(document.doiId_s));
	const halId = first(document.halId_s);
	const url = normalizeHttpUrl(first(document.uri_s)) ?? (halId ? `https://hal.science/${encodeURIComponent(halId)}` : undefined);
	// A file under embargo is listed too, but only its depositors can open it.
	const open = document.openAccess_bool === true;
	return {
		title,
		doi,
		arxiv: normalizeArxivId(first(document.arxivId_s)) ?? normalizeArxivId(doi),
		url,
		pdfUrl: open ? normalizeHttpUrl(first(document.fileMain_s)) : undefined,
		oaUrl: open ? url : undefined,
		abstract: cleanText(first(document.abstract_s)),
		authors: [document.authFullName_s ?? []].flat().slice(0, MAX_AUTHORS).flatMap(name => cleanText(name, 100) ?? []),
		venue: cleanText(first(document.journalTitle_s) ?? first(document.conferenceTitle_s) ?? first(document.bookTitle_s), 200),
		published: publishedDate(first(document.producedDate_s)),
	};
}

async function searchHal(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const { doi } = query;
	const params = new URLSearchParams({
		q: doi ? `doiId_s:${quoted(doi)}` : searchTerms(query.text).join(" AND "),
		wt: "json",
		fl: HAL_FIELDS,
		rows: String(query.limit),
	});
	if (!doi) {
		params.append("fq", HAL_NOT_PAPERS);
		if (query.after || query.before) {
			// The production date is the one every record has; `publicationDate_tdate` can be missing.
			const from = query.after ? `${query.after}T00:00:00Z` : "*";
			const to = query.before ? `${query.before}T00:00:00Z}` : "*]";
			params.append("fq", `producedDate_tdate:[${from} TO ${to}`);
		}
	}
	const data = await getJson<{ response?: { docs?: HalDocument[] | null } | null; error?: { msg?: unknown } | null }>(
		"HAL",
		`${HAL_URL}?${params}`,
		paced(context, "hal", HAL_INTERVAL_MS),
		headers(context),
	);
	if (!data) return [];
	// HAL answers a rejected query with HTTP 200 and an error body.
	if (data.error) {
		throw new SearchProviderError("papers", `HAL rejected the query: ${cleanText(data.error.msg, 200) ?? "no reason given"}`, 502);
	}
	const papers = rows("HAL", data.response?.docs).flatMap(document => halPaper(document) ?? []);
	return doi ? papers.filter(paper => paper.doi === doi) : papers;
}

export const repositoriesSources: readonly PaperSource[] = [
	{ id: "zenodo", label: "Zenodo", keyProvider: "zenodo", unsupported, search: searchZenodo },
	{ id: "openaire", label: "OpenAIRE Graph (CC BY)", keyProvider: "openaire", unsupported, search: searchOpenAire },
	{ id: "doaj", label: "DOAJ", unsupported, search: searchDoaj },
	{ id: "hal", label: "HAL", unsupported, search: searchHal },
];
