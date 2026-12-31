/**
 * Academic papers search provider.
 *
 * Fans one query out to the scholarly indexes in parallel (OpenAlex,
 * Semantic Scholar, Europe PMC, Crossref, Google Scholar and CORE by default), merges the answers into
 * one record per work (DOI, arXiv id, or normalized title + year), and ranks
 * by how many indexes agree. Each index failing, timing out, or not
 * supporting the query shape becomes a note in the answer, never a failed
 * call, unless every index fails.
 *
 * Query directives on top of the shared syntax (`after:`/`before:`, quoted
 * phrases): `doi:<doi>` looks one work up; `cites:<id>` lists works citing it
 * and `refs:<id>` the works it references, where `<id>` is a DOI, arXiv id, or
 * OpenAlex work id (`W123`).
 *
 * Results link the DOI (or arXiv abstract) page, which `read` resolves to the
 * work's metadata; snippets carry the index provenance, citation count, venue,
 * open-access PDF link, and abstract. Full text stays with `read`.
 *
 * Configuration: `papers.sources` / `PAPERS_SOURCES`, `papers.email` /
 * `PAPERS_EMAIL`, optional `openalex` (`OPENALEX_API_KEY`),
 * `semantic-scholar` (`SEMANTIC_SCHOLAR_API_KEY`) and `core`
 * (`CORE_API_KEY`) credentials; Google Scholar uses SerpApi directly.
 */
import { $env } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { userConfigValue } from "../../config";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../../search/query";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../../search/types";
import {
	clampNumResults,
	dateToAgeSeconds,
	type FanOutDeadlines,
	fanOutWithDeadlines,
	recencyAfterDate,
	withHardTimeout,
} from "../../search/utils";
import { coreSource } from "./core";
import { crossrefSource } from "./crossref";
import { europePmcSource } from "./europepmc";
import { type MergedPaper, mergePapers } from "./merge";
import { openAlexSource } from "./openalex";
import { googleScholarSource } from "./scholar";
import { semanticScholarSource } from "./semantic";
import { preprintsSources } from "./preprints";
import { medicalSources } from "./medical";
import { repositoriesSources } from "./repositories";
import { publishersSources } from "./publishers";
import { archiveSources } from "./openalex";
import { enrichWithUnpaywall } from "./unpaywall";
import {
	DEFAULT_PAPER_SOURCES,
	normalizeDoi,
	PAPER_SOURCE_IDS,
	type Paper,
	type PaperQuery,
	type PaperSource,
	type PaperSourceId,
	parseWorkRef,
} from "./types";

const adapters = [openAlexSource, semanticScholarSource, europePmcSource, crossrefSource, googleScholarSource, coreSource,
	...preprintsSources, ...medicalSources, ...repositoriesSources, ...publishersSources, ...archiveSources];
export const SOURCES = Object.fromEntries(adapters.map(source => [source.id, source])) as Record<PaperSourceId, PaperSource>;

const DEFAULT_NUM_RESULTS = 12;
const MAX_NUM_RESULTS = 40;
const MAX_SNIPPET_ABSTRACT_CHARS = 600;
const MAX_LISTED_AUTHORS = 3;

/**
 * Soft deadline: past it the fan-out returns once one index has answered.
 * OpenAlex and Semantic Scholar answer in 0.1-1s and Crossref in 1-2.5s
 * (measured 2026-12); uncached Europe PMC searches take 20-40s, so it is bonus
 * coverage past this point and this value is the usual latency floor.
 */
const SOFT_DEADLINE_MS = 4_000;
/**
 * Soft deadline for `doi:` lookups: point queries that OpenAlex and Crossref
 * resolve in well under a second, so a slow index never sets their latency.
 */
const LOOKUP_SOFT_DEADLINE_MS = 1_500;
/** Unpaywall enrichment budget after the fan-out; best-effort and inside the overall hard deadline. */
const UNPAYWALL_BUDGET_MS = 2_000;

/** Hard deadline: the fan-out returns whatever it has. */
const HARD_DEADLINE_MS = 30_000;

/**
 * Repeat queries within a session (retries, reformulations) skip the network
 * and the daily index budgets. Answers missing a slow index are cached too:
 * Europe PMC routinely misses the soft deadline, and re-asking would only
 * spend the other indexes' budgets on the same result.
 */
const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 15 * 60_000;
const cache = new LRUCache<string, SearchResponse>({ max: CACHE_MAX_ENTRIES, ttl: CACHE_TTL_MS });

/** Indexes match plain terms and quoted phrases; operators would be searched literally. */
const PAPERS_QUERY_SYNTAX: QuerySyntax = { phrases: true };

const DIRECTIVE = /^(doi|cites|refs):(.+)$/i;

interface PapersSearchOptions {
	/** The plugin's settings, which win over omp's config file and the environment. */
	settings?: Readonly<Record<string, unknown>>;
	apiKeys?: ReadonlySet<string>;
	withApiKey?<T>(credentialId: string, run: (key: string) => Promise<T>): Promise<T>;
	deadlines?: Partial<FanOutDeadlines>;
}

const SETTING_ENV = { "papers.sources": "PAPERS_SOURCES", "papers.email": "PAPERS_EMAIL" } as const;

function settingValue(
	id: keyof typeof SETTING_ENV,
	settings: Readonly<Record<string, unknown>> = {},
): string | undefined {
	for (const value of [settings[id], userConfigValue(id), $env[SETTING_ENV[id]]]) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Indexes named by `papers.sources`, in the given (ranking-priority) order;
 * all of them when unset.
 *
 * @throws {SearchProviderError} 400 naming an unknown index.
 */
function configuredSources(settings?: Readonly<Record<string, unknown>>): PaperSourceId[] {
	const value = settingValue("papers.sources", settings);
	if (!value) return [...DEFAULT_PAPER_SOURCES];
	const ids = [
		...new Set(
			value
				.split(",")
				.map(id => id.trim().toLowerCase())
				.filter(Boolean),
		),
	];
	for (const id of ids) {
		if (!(PAPER_SOURCE_IDS as readonly string[]).includes(id)) {
			throw new SearchProviderError(
				"papers",
				`Unknown papers source "${id}" in papers.sources (known: ${PAPER_SOURCE_IDS.join(", ")})`,
				400,
			);
		}
	}
	return ids as PaperSourceId[];
}

function directiveError(message: string): SearchProviderError {
	return new SearchProviderError("papers", message, 400);
}

/**
 * Split a parsed query into the keyword text and the paper directives.
 *
 * @throws {SearchProviderError} 400 for a malformed directive operand, or a
 *   query with neither keywords nor a `doi:`/`cites:`/`refs:` directive.
 */
function buildPaperQuery(parsed: StructuredQuery, recency: SearchParams["recency"], limit: number): PaperQuery {
	const query: PaperQuery = { text: "", limit, after: parsed.after, before: parsed.before };
	if (!query.after && !query.before && recency) query.after = recencyAfterDate(recency);
	const terms = [];
	for (const term of parsed.terms) {
		const directive = !term.phrase && !term.negated ? term.text.match(DIRECTIVE) : null;
		if (!directive) {
			terms.push(term);
			continue;
		}
		const [, name, operand] = directive;
		if (name.toLowerCase() === "doi") {
			query.doi = normalizeDoi(operand);
			if (!query.doi) throw directiveError(`doi: needs a DOI such as 10.1145/3366423.3380306, got "${operand}"`);
			continue;
		}
		const ref = parseWorkRef(operand);
		if (!ref) {
			throw directiveError(`${name}: needs a DOI, arXiv id, or OpenAlex work id (W123), got "${operand}"`);
		}
		if (name.toLowerCase() === "cites") query.cites = ref;
		else query.refs = ref;
	}
	if (query.cites && query.refs) throw directiveError("Use either cites: or refs:, not both");
	// `intitle:`/`intext:` values are keywords to an index matching title and abstract together.
	const scoped = [...parsed.inTitle, ...parsed.inText].map(text => ({ text }));
	query.text = formatQuery({ ...parsed, raw: "", terms: [...terms, ...scoped] }, PAPERS_QUERY_SYNTAX);
	if (!query.text && !query.doi && !query.cites && !query.refs) {
		throw directiveError("Paper search needs keywords or a doi:, cites:, or refs: directive");
	}
	return query;
}

function toSource({ paper, sources }: MergedPaper): SearchSource | undefined {
	// Canonical link: DOI page, then arXiv abstract, then the index's landing page.
	// An arXiv-minted DOI (10.48550/arxiv.*) only redirects to the arXiv abstract
	// page, so link there directly: the redirect is certain, and `site:arxiv.org`
	// scoping keeps the paper instead of filtering out every DOI link.
	const mintedArxiv = paper.doi?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
	const url = mintedArxiv
		? `https://arxiv.org/abs/${mintedArxiv}`
		: paper.doi
			? `https://doi.org/${paper.doi}`
			: paper.arxiv
				? `https://arxiv.org/abs/${paper.arxiv}`
				: paper.url;
	if (!url) return undefined;
	const meta = [
		sources.map(id => SOURCES[id].label).join(" + "),
		paper.citations !== undefined ? `${paper.citations} citations` : undefined,
		paper.venue,
		paper.arxiv && paper.doi ? `arXiv:${paper.arxiv}` : undefined,
		paper.pdfUrl ? `PDF: ${paper.pdfUrl}` : paper.oaUrl ? `Open access: ${paper.oaUrl}` : undefined,
	].filter(Boolean);
	const abstract =
		paper.abstract && paper.abstract.length > MAX_SNIPPET_ABSTRACT_CHARS
			? `${paper.abstract.slice(0, MAX_SNIPPET_ABSTRACT_CHARS - 1)}…`
			: paper.abstract;
	const authors =
		paper.authors.length > MAX_LISTED_AUTHORS
			? `${paper.authors.slice(0, MAX_LISTED_AUTHORS).join(", ")} et al.`
			: paper.authors.join(", ");
	return {
		title: paper.title,
		url,
		snippet: [meta.join(" · "), abstract].filter(Boolean).join("\n"),
		publishedDate: paper.published,
		ageSeconds: dateToAgeSeconds(paper.published),
		author: authors || undefined,
	};
}

/**
 * Search the configured scholarly indexes and merge their answers.
 *
 * # Errors
 * {@link SearchProviderError} 400 for an unusable query or configuration,
 * 503 when no index answered (every one failed, timed out, or was skipped).
 */
export async function searchPapers(params: SearchParams, options: PapersSearchOptions = {}): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	const query = buildPaperQuery(parsed, params.recency, numResults);
	const sourceIds = configuredSources(options.settings);
	const email = settingValue("papers.email", options.settings);

	// Do not cache permissioned sources across credential, account or licence changes.
	const key = sourceIds.some(id => SOURCES[id].requiresKey) ? undefined : JSON.stringify([
		sourceIds, email ?? "", sourceIds.includes("scholar") && options.apiKeys?.has("serpapi"),
		{ ...query, text: query.text.toLowerCase() },
	]);
	const cached = key && cache.get(key);
	if (cached) return { ...cached, answer: `${cached.answer} (cached)` };

	const notes: string[] = [];
	const runnable: PaperSource[] = [];
	for (const id of sourceIds) {
		const source = SOURCES[id];
		const reason = source.requiresKey && source.keyProvider && !options.apiKeys?.has(source.keyProvider)
			? `missing ${source.keyProvider} credential` : source.unsupported(query, options.apiKeys, email);
		if (reason) notes.push(`${source.label} skipped: ${reason}`);
		else runnable.push(source);
	}
	if (runnable.length === 0) {
		throw new SearchProviderError("papers", `No configured index supports this query (${notes.join("; ")})`, 400);
	}

	const fetchImpl = params.fetch ?? fetch;
	const elapsed: number[] = [];
	const hardSignal = withHardTimeout(params.signal, params.timeoutMs);
	const started = performance.now();
	const { results, failures } = await fanOutWithDeadlines(
		runnable.map((source, index) => async (signal: AbortSignal) => {
			const run = (apiKey?: string) => source.search(query, { fetch: fetchImpl, signal, email, apiKey });
			const id = source.keyProvider;
			const papers = id && options.apiKeys?.has(id) && options.withApiKey ? await options.withApiKey(id, run) : await run();
			elapsed[index] = performance.now() - started;
			return papers;
		}),
		hardSignal,
		{
			softMs: options.deadlines?.softMs ?? (query.doi ? LOOKUP_SOFT_DEADLINE_MS : SOFT_DEADLINE_MS),
			hardMs: options.deadlines?.hardMs ?? HARD_DEADLINE_MS,
		},
	);
	params.signal?.throwIfAborted();
	const waited = performance.now() - started;

	const failed = new Map(failures.map(({ index, error }) => [index, error]));
	const answered: { source: PaperSourceId; papers: Paper[] }[] = [];
	const coverage = runnable.map((source, index) => {
		const papers = results[index];
		if (papers) {
			answered.push({ source: source.id, papers });
			return `${source.label} ${papers.length} (${(elapsed[index] / 1000).toFixed(1)}s)`;
		}
		const error = failed.get(index);
		if (!failed.has(index)) return `${source.label} timed out after ${(waited / 1000).toFixed(1)}s`;
		return `${source.label} failed: ${error instanceof Error ? error.message : String(error)}`;
	});
	const answer = `Indexes: ${[...coverage, ...notes].join("; ")}.`;
	if (answered.length === 0) {
		throw new SearchProviderError("papers", `No paper index answered. ${answer}`, 503);
	}

	const merged = mergePapers(answered);
	if (email) {
		await enrichWithUnpaywall(merged.slice(0, numResults), {
			fetch: fetchImpl,
			signal: withHardTimeout(hardSignal, UNPAYWALL_BUDGET_MS),
			email,
			maxLookups: numResults,
		});
	}
	const sources = merged.flatMap(entry => toSource(entry) ?? []).slice(0, numResults);
	const response: SearchResponse = { provider: "papers", sources, answer };
	if (key) cache.set(key, response);
	return response;
}

/** Drops cached searches, for tests. */
export function clearPapersCache(): void {
	cache.clear();
}

/** Whether a search would use an index without a key of the user's. */
export function papersIsKeyless(settings: Readonly<Record<string, unknown>>, apiKeys: ReadonlySet<string>): boolean {
	let ids: PaperSourceId[];
	try {
		ids = configuredSources(settings);
	} catch {
		// The search itself reports the unusable setting.
		return false;
	}
	return ids.some(id => {
		const { keyProvider, requiresKey } = SOURCES[id];
		return !requiresKey && (!keyProvider || !apiKeys.has(keyProvider));
	});
}
