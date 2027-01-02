/**
 * `combined`: one search over the providers the user lists in `combine.sources`,
 * merged into one list and, with `searchRerank` set, ordered by meaning.
 *
 * The list is read from the user's own config only: it decides who receives the
 * query and which keys are spent.
 */
import { userConfigValue } from "./config";
import type { SearchContext, SearchDefinition, SearchHost, SearchRequest } from "./hook";
import type { Reranker } from "./rerank";
import { mergeSources } from "./search/merge";
import { applyQueryConstraints, parseSearchQuery, scopeConstraints } from "./search/query";
import { SEARCH_LABELS, SearchProviderError, type SearchResponse } from "./search/types";
import { clampNumResults, fanOutWithDeadlines } from "./search/utils";

const ID = "combined";
const SETTING = "combine.sources";
const MAX_SOURCES = 6;
/** Takes a video, not a search. */
const UNSUITABLE = "serpapi-transcript";
const DEFAULT_RESULTS = 10;
const MAX_RESULTS = 30;
const SOFT_DEADLINE_MS = 10_000;
const HARD_DEADLINE_MS = 25_000;
/** Kept free of the search's time for ordering the results. */
const RERANK_RESERVE_MS = 4_000;
const MAX_REASON_CHARS = 160;

interface Member {
	id: string;
	definition: SearchDefinition;
	credentials: { id: string; env: string; optional: boolean }[];
}

function readMembers(value: unknown, engines: ReadonlyMap<string, SearchDefinition>): Member[] {
	const list = typeof value === "string" ? value.split(",") : value;
	if (!Array.isArray(list) || !list.every(id => typeof id === "string")) {
		throw new Error(`${SETTING} must be a list of provider names`);
	}
	const ids = [...new Set(list.map(id => id.trim().toLowerCase()).filter(Boolean))];
	if (ids.length < 2 || ids.length > MAX_SOURCES) throw new Error(`${SETTING} takes 2 to ${MAX_SOURCES} providers`);
	return ids.map(id => {
		const definition = engines.get(id);
		if (!definition || id === UNSUITABLE) throw new Error(`${SETTING}: "${id}" cannot be combined`);
		const credentials = [definition.credentials ?? []].flat().map(credential => ({
			id: credential.id ?? id,
			env: [credential.env ?? []].flat().join(" or "),
			optional: credential.optional === true,
		}));
		return { id, definition, credentials };
	});
}

/** The context as the member would see it on its own. */
function memberContext({ credentials }: Member, { settings, apiKeys }: SearchContext): SearchContext {
	const found = credentials.filter(({ id }) => apiKeys.has(id)).map(({ id }) => id);
	return { settings, hasApiKey: found.length > 0, apiKeys: new Set(found) };
}

/** Why a member cannot search, or `undefined` when it can. */
async function obstacle(member: Member, context: SearchContext): Promise<string | undefined> {
	const missing = member.credentials.filter(({ id, optional }) => !optional && !context.apiKeys.has(id));
	if (missing.length > 0) return `needs ${missing.map(({ env }) => env).join(", ")}`;
	if ((await member.definition.isAvailable?.(memberContext(member, context))) === false) return "not available";
	return undefined;
}

function isKeyless(member: Member, context: SearchContext): boolean {
	const { keyless } = member.definition;
	const own = memberContext(member, context);
	return (typeof keyless === "function" ? keyless(own) : keyless) ?? !own.hasApiKey;
}

async function searchCombined(
	members: readonly Member[],
	rerank: Reranker | undefined,
	request: SearchRequest,
): Promise<Omit<SearchResponse, "provider">> {
	const { signal, timeoutMs } = request;
	const started = performance.now();
	const limit = Math.floor(clampNumResults(request.numSearchResults ?? request.limit, DEFAULT_RESULTS, MAX_RESULTS));
	// A short list is still chosen from a full one.
	const wanted = Math.max(limit, DEFAULT_RESULTS);
	const obstacles = await Promise.all(members.map(member => obstacle(member, request)));
	const ready = members.filter((_, index) => obstacles[index] === undefined);

	const hardMs = Math.min(HARD_DEADLINE_MS, timeoutMs - Math.min(RERANK_RESERVE_MS, timeoutMs / 4));
	const { results, failures } = await fanOutWithDeadlines(
		ready.map(member => (memberSignal: AbortSignal) => {
			const context = memberContext(member, request);
			const [firstKey] = context.apiKeys;
			return member.definition.search({
				...request,
				...context,
				limit: wanted,
				numSearchResults: wanted,
				signal: memberSignal,
				withApiKey: (attempt, keyId = firstKey ?? member.id) => request.withApiKey(attempt, keyId),
			});
		}),
		signal,
		{ softMs: Math.min(SOFT_DEADLINE_MS, hardMs / 2), hardMs },
	);
	signal.throwIfAborted();

	// In the configured order, whichever answered first, so that equal searches give equal lists.
	const coverage = members.map((member, index) => {
		const { label } = member.definition;
		const at = ready.indexOf(member);
		if (at < 0) return `${label}: ${obstacles[index]}`;
		const result = results[at];
		if (result) return `${label}: ${result.sources.length}`;
		const failure = failures.find(entry => entry.index === at);
		if (!failure) return `${label}: too slow`;
		const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
		return `${label}: failed (${reason.slice(0, MAX_REASON_CHARS)})`;
	});
	const summary = `Results by source: ${coverage.join("; ")}.`;
	if (!results.some(Boolean)) throw new SearchProviderError(ID, `No combined source answered. ${summary}`, 503);

	const merged = mergeSources(results.flatMap(result => (result ? [result.sources] : [])));
	// omp applies these as well, but only to what is left after the cut below.
	const parsed = request.parsedQuery ?? parseSearchQuery(request.query);
	const { sources } = applyQueryConstraints(merged, parsed);
	if (merged.length > 0 && sources.length === 0) {
		return { answer: `${summary} None matched \`${scopeConstraints(parsed)?.label}\`.`, sources };
	}
	if (!rerank || sources.length < 2) return { answer: summary, sources: sources.slice(0, limit) };

	const { order, skipped } = await rerank({
		query: request.query,
		sources,
		signal,
		fetch: request.fetch,
		// Ordering must not cost the results: it ends well before omp gives up on the search.
		budgetMs: (timeoutMs - (performance.now() - started)) * 0.8,
	});
	return {
		answer: skipped ? `${summary} Not reranked: ${skipped}.` : `${summary} Reranked by meaning.`,
		sources: order.slice(0, limit).map(index => sources[index]!),
	};
}

/**
 * Registers `combined` when `combine.sources` is set.
 *
 * @throws {Error} for a list that names an unknown provider or too few or many.
 */
export function registerCombinedSearch(
	host: SearchHost,
	engines: ReadonlyMap<string, SearchDefinition>,
	rerank: Reranker | undefined,
): void {
	const value = userConfigValue(SETTING);
	if (value === undefined || value === null) return;
	const members = readMembers(value, engines);
	const credentials = new Map(
		members.flatMap(({ id, definition }) =>
			[definition.credentials ?? []].flat().map(credential => {
				const keyId = credential.id ?? id;
				// A member without its key is left out; the others still search.
				return [keyId, { ...credential, id: keyId, optional: true }] as const;
			}),
		),
	);
	host.registerSearchProvider(ID, {
		label: SEARCH_LABELS[ID]!,
		description: `Several sources at once, merged: ${members.map(({ id }) => id).join(", ")}`,
		credentials: [...credentials.values()],
		keyless: context => members.some(member => isKeyless(member, context)),
		isAvailable: async context =>
			(await Promise.all(members.map(member => obstacle(member, context)))).some(reason => reason === undefined),
		search: request => searchCombined(members, rerank, request),
	});
}
