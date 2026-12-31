/**
 * Publisher-scoped adapters.
 *
 * SSRN, IEEE Xplore and ACM DL are answered from Crossref's registry metadata,
 * narrowed to the publisher's DOI prefix; the publishers' own sites and APIs
 * are never contacted. Coverage is therefore what Crossref holds: works without
 * a DOI, or registered under another prefix, are missing, and abstracts are
 * present only when the publisher deposited them.
 * Docs: https://www.crossref.org/documentation/retrieve-metadata/rest-api/rest-api-filters/
 *
 * BASE (Bielefeld Academic Search Engine) uses its HTTP search interface, which
 * is licensed for non-commercial use with an approved key, at one request per
 * second. It runs only with `BASE_NONCOMMERCIAL=1` and a `base` credential.
 * Docs: https://www.base-search.net/about/download/base_interface.pdf
 */
import { SearchProviderError } from "../../search/types";
import { normalizeHttpUrl } from "../../search/utils";
import { searchCrossref } from "./crossref";
import { getJson, userAgent } from "./http";
import { paced } from "./paced";
import {
	cleanText,
	dayBefore,
	withinDates,
	normalizeArxivId,
	normalizeDoi,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type SourceContext,
} from "./types";

/** A publisher's slice of Crossref: works whose DOI starts with `doiStart`. */
function viaCrossref(id: PaperSource["id"], name: string, doiStart: string): PaperSource {
	const prefix = doiStart.slice(0, doiStart.indexOf("/"));
	return {
		id,
		label: `${name} (via Crossref)`,
		unsupported: query => {
			if (query.cites || query.refs) return "no citation hops";
			if (query.doi && !query.doi.startsWith(doiStart)) return `only covers DOIs starting with ${doiStart}`;
			return undefined;
		},
		async search(query, context) {
			const papers = await searchCrossref(query, context, prefix);
			// The `prefix` filter matches the DOI's current owner, which can differ from the DOI's own prefix.
			return papers.filter(paper => (query.doi ? paper.doi === query.doi : paper.doi?.startsWith(doiStart)));
		},
	};
}

const BASE_URL = "https://api.base-search.net/cgi-bin/BaseHttpSearchInterface.fcgi";
const BASE_FIELDS = "dctitle,dccreator,dcdate,dcyear,dcdoi,dclink,dcdescription,dcoa";
const BASE_INTERVAL_MS = 1_000;
const BASE_MAX_QUERY_CHARS = 1_000;
const MAX_AUTHORS = 10;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** Index record; multi-valued fields arrive as arrays. */
interface BaseRecord {
	dctitle?: unknown;
	dccreator?: unknown;
	dcdate?: unknown;
	dcyear?: unknown;
	dcdoi?: unknown;
	dclink?: unknown;
	dcdescription?: unknown;
	dcoa?: unknown;
}

interface BaseAnswer {
	response?: { docs?: BaseRecord[] | null } | null;
	error?: unknown;
}

function values(field: unknown): unknown[] {
	return Array.isArray(field) ? field : [field];
}

/** Keywords with quoted phrases kept and every other Solr operator blanked; empty when nothing searchable is left. */
function baseKeywords(text: string): string {
	const cleaned = text
		.split(/("[^"]*")/)
		.map((part, index) => {
			if (index % 2 === 1) return WORD_CHARACTER.test(part) ? part.replace(/[\\*?]/g, " ") : " ";
			return part.replace(/[+\-!(){}[\]^"~*?:\\/&|]/g, " ").replace(/\b(?:AND|OR|NOT)\b/g, " ");
		})
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	return WORD_CHARACTER.test(cleaned) ? cleaned : "";
}

/** The `query` parameter. BASE ranges cover years only, so date bounds widen to whole years here. */
function baseQuery(query: PaperQuery): string {
	if (query.doi) return `dcdoi:"${query.doi.replace(/["\\]/g, "\\$&")}"`;
	const text = baseKeywords(query.text);
	if (!text || (!query.after && !query.before)) return text;
	const from = query.after?.slice(0, 4) ?? "1000";
	const to = query.before ? dayBefore(query.before).slice(0, 4) : "9999";
	return `${text} dcyear:[${from} TO ${to}]`;
}

function toPaper(record: BaseRecord, wantedDoi: string | undefined): Paper | undefined {
	const title = cleanText(values(record.dctitle)[0], 400);
	if (!title) return undefined;
	const dois = values(record.dcdoi).flatMap(value => normalizeDoi(value) ?? []);
	const doi = wantedDoi ? dois.find(value => value === wantedDoi) : dois[0];
	if (wantedDoi && !doi) return undefined;
	const link = normalizeHttpUrl(values(record.dclink)[0]);
	const date = values(record.dcdate)[0];
	const year = values(record.dcyear)[0];
	return {
		title,
		doi,
		arxiv: normalizeArxivId(doi) ?? normalizeArxivId(link),
		url: link,
		oaUrl: Number(values(record.dcoa)[0]) === 1 ? link : undefined,
		abstract: cleanText(values(record.dcdescription)[0]),
		authors: values(record.dccreator)
			.slice(0, MAX_AUTHORS)
			.flatMap(author => cleanText(author, 100) ?? []),
		published:
			(typeof date === "string" ? date.match(/^\d{4}(?:-\d{2}(?:-\d{2})?)?(?!\d)/)?.[0] : undefined) ??
			(year ? String(year) : undefined),
	};
}

/** BASE's denial text quotes the caller's IP address and user agent, so it is not repeated. */
function baseDenied(status: number): SearchProviderError {
	return new SearchProviderError("papers", "BASE denied access: the API key is not approved or not valid", status);
}

/**
 * `error` as a BASE failure that keeps only the status. BASE takes the API key
 * in the URL, and upstream or transport text may quote all or part of it.
 */
function baseFailure(error: unknown): SearchProviderError {
	const status = (error instanceof SearchProviderError ? error.status : undefined) ?? 502;
	if (status === 401 || status === 403) return baseDenied(status);
	return new SearchProviderError("papers", `BASE request failed (${status})`, status);
}

/** Records of a parsed answer; BASE reports some failures inside a 200 body. */
function baseRecords(answer: BaseAnswer): BaseRecord[] {
	if (answer.error !== undefined) {
		const message = String(answer.error);
		if (/no results found/i.test(message)) return [];
		if (/access denied/i.test(message)) throw baseDenied(403);
		if (/unavailable/i.test(message)) throw new SearchProviderError("papers", "BASE is down for maintenance", 503);
		throw new SearchProviderError("papers", "BASE rejected the request", 502);
	}
	const docs = answer.response?.docs;
	if (!Array.isArray(docs)) throw new SearchProviderError("papers", "BASE returned an unexpected answer", 502);
	return docs;
}

async function searchBase(query: PaperQuery, context: SourceContext): Promise<Paper[]> {
	const { apiKey } = context;
	if (!apiKey) throw new SearchProviderError("papers", "BASE needs an approved API key", 401);
	const params = new URLSearchParams({
		func: "PerformSearch",
		query: baseQuery(query),
		hits: String(query.limit),
		fields: BASE_FIELDS,
		format: "json",
		apikey: apiKey,
	});
	let answer: BaseAnswer | undefined;
	try {
		answer = await getJson<BaseAnswer>("BASE", `${BASE_URL}?${params}`, paced(context, "base", BASE_INTERVAL_MS), {
			"User-Agent": userAgent(context.email),
		});
	} catch (error) {
		if (context.signal.aborted) throw error;
		throw baseFailure(error);
	}
	if (!answer) return [];
	const papers = baseRecords(answer).flatMap(record => toPaper(record, query.doi) ?? []);
	return query.doi ? papers : papers.filter(paper => withinDates(paper.published, query));
}

const baseSource: PaperSource = {
	id: "base",
	label: "BASE",
	keyProvider: "base",
	requiresKey: true,
	unsupported: (query, apiKeys) => {
		if (process.env.BASE_NONCOMMERCIAL !== "1") {
			return "licensed for non-commercial use only; set BASE_NONCOMMERCIAL=1 to confirm";
		}
		if (!apiKeys?.has("base")) return "needs an approved BASE API key";
		if (query.cites || query.refs) return "no citation hops";
		const text = baseQuery(query);
		if (!text) return "no searchable keywords";
		return text.length > BASE_MAX_QUERY_CHARS ? `query exceeds ${BASE_MAX_QUERY_CHARS} characters` : undefined;
	},
	search: searchBase,
};

export const publishersSources: readonly PaperSource[] = [
	viaCrossref("ssrn", "SSRN", "10.2139/ssrn."),
	viaCrossref("ieee", "IEEE Xplore", "10.1109/"),
	viaCrossref("acm", "ACM Digital Library", "10.1145/"),
	baseSource,
];
