/**
 * Optional semantic ordering of merged results by a rerank endpoint the user
 * names (`searchRerank` in the user's `config.yml`): the
 * `{ model, query, documents }` request that Cohere, Jina, Voyage and
 * OpenRouter share.
 *
 * It only ever reorders. Whatever goes wrong, the results keep the order they
 * had. What leaves the machine is bounded by the configuration: the search text
 * and result titles, snippets if allowed, never an address, and nothing about a
 * result on a private host.
 */
import { isRecord, readBoundedBody, truncate, tryParseJson } from "@oh-my-pi/pi-utils";
import { userConfigValue } from "./config";
import type { SearchHost } from "./hook";
import { isLoopback, type McpServer, parseHttpServer } from "./mcp/engines";
import { isServerReady, resolveReferences } from "./mcp/search";
import { parseSearchQuery } from "./search/query";
import type { FetchImpl, SearchSource } from "./search/types";

const SETTING = "searchRerank";
const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_QUERY_CHARS = 1_000;
const MAX_DOCUMENT_CHARS = 600;
/** Pause after a failure, so a broken endpoint does not slow every search. */
const REST_MS = 5 * 60_000;
/** A ranking is reused this long, also when omp ranks results this extension has already ranked. */
const REUSE_MS = 5 * 60_000;
const MAX_REUSED = 32;

/** Integer settings: default, smallest and largest value. */
const LIMITS = {
	maxCandidates: [30, 2, 100],
	maxChars: [12_000, 500, 100_000],
	maxPerDay: [200, 1, 10_000],
	timeoutMs: [3_000, 100, 10_000],
} as const;
type Limits = Record<keyof typeof LIMITS, number>;

export interface RerankConfig extends Limits {
	server: Extract<McpServer, { transport: "http" }>;
	model: string;
	/** Whether snippets are sent along with titles. */
	snippets: boolean;
	/** Whether omp's own `web_search` results may be sent too. */
	native: boolean;
}

export interface RerankRequest {
	query: string;
	sources: readonly Pick<SearchSource, "title" | "url" | "snippet">[];
	signal: AbortSignal;
	fetch?: FetchImpl;
	/** Longest wait the caller can afford; the configured `timeoutMs` still applies. */
	budgetMs?: number;
}

export interface Ranking {
	/** Every index of `sources`, in the new order. */
	order: number[];
	/** Why the order was left alone. */
	skipped?: string;
}

/** Rejects only when the request's signal aborts. */
export type Reranker = (request: RerankRequest) => Promise<Ranking>;

/** Reads the setting; a faulty one turns reranking off and is described in `problems`. */
export function parseRerankConfig(raw: unknown, problems: string[]): RerankConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isRecord(raw)) {
		problems.push(`${SETTING} must be an object`);
		return undefined;
	}
	const before = problems.length;
	const known = ["url", "model", "headers", "send", "native", ...Object.keys(LIMITS)];
	for (const key of Object.keys(raw)) {
		if (!known.includes(key)) problems.push(`${SETTING}.${key} is not a known key (${known.join(", ")})`);
	}
	const server = parseHttpServer({ url: raw.url, headers: raw.headers }, SETTING, problems);
	if (server?.transport === "http" && server.headers.length === 0) {
		const url = new URL(server.url);
		if (url.protocol === "http:" && !isLoopback(url.hostname)) {
			problems.push(`${SETTING}.url must use https for another machine`);
		}
	}
	const { model, send = "titles", native = false } = raw;
	if (typeof model !== "string" || !model.trim()) problems.push(`${SETTING}.model must name the rerank model`);
	if (send !== "titles" && send !== "snippets") problems.push(`${SETTING}.send must be "titles" or "snippets"`);
	if (typeof native !== "boolean") problems.push(`${SETTING}.native must be true or false`);
	const limits = {} as Limits;
	for (const [name, [fallback, min, max]] of Object.entries(LIMITS)) {
		const value = raw[name] ?? fallback;
		if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
			limits[name as keyof Limits] = value;
		} else {
			problems.push(`${SETTING}.${name} must be an integer from ${min} to ${max}`);
		}
	}
	if (problems.length > before || server?.transport !== "http") return undefined;
	return { ...limits, server, model: (model as string).trim(), snippets: send === "snippets", native: native === true };
}

const PRIVATE_SUFFIX = /\.(?:local|localhost|internal|intranet|lan|corp|home|private|home\.arpa)$/;

/** Whether an address is plausibly on the public web: a dotted name, not an IP address, no login in it. */
function isPublic(address: string): boolean {
	try {
		const { hostname, username, password } = new URL(address);
		const host = hostname.replace(/\.$/, "");
		return (
			!username && !password && host.includes(".") && !/^[\d.]+$/.test(host) && !host.startsWith("[") &&
			!PRIVATE_SUFFIX.test(host)
		);
	} catch {
		return false;
	}
}

const withoutAddresses = (text: string): string => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ").replace(/\s+/g, " ").trim();

/** Indices the endpoint ranked, best first; equal scores keep their order. `undefined` for an unusable reply. */
function readRanking(reply: unknown, count: number): number[] | undefined {
	if (!isRecord(reply)) return undefined;
	const entries = reply.results ?? reply.data;
	if (!Array.isArray(entries)) return undefined;
	const scores = new Map<number, number>();
	for (const entry of entries) {
		if (!isRecord(entry)) return undefined;
		const { index, relevance_score: score } = entry;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) return undefined;
		if (typeof score !== "number" || !Number.isFinite(score) || scores.has(index)) return undefined;
		scores.set(index, score);
	}
	if (scores.size === 0) return undefined;
	return [...scores].sort(([a, x], [b, y]) => y - x || a - b).map(([index]) => index);
}

export function createReranker(config: RerankConfig): Reranker {
	const { server, model, snippets, maxCandidates, maxChars, maxPerDay, timeoutMs } = config;
	let day = "";
	let used = 0;
	let restUntil = 0;
	const recent = new Map<string, { until: number; positions: ReadonlyMap<string, number> }>();

	return async ({ query, sources, signal, fetch: fetchImpl = fetch, budgetMs = timeoutMs }) => {
		signal.throwIfAborted();
		const order = sources.map((_, index) => index);
		const skip = (skipped: string): Ranking => ({ order, skipped });

		// Directives such as `site:` can name private hosts and say nothing about meaning.
		const text = truncate(withoutAddresses(parseSearchQuery(query).text), MAX_QUERY_CHARS);
		if (!text) return skip("the query has no search terms");
		const sent: number[] = [];
		const documents: string[] = [];
		let chars = text.length;
		for (const [index, { title, url, snippet }] of sources.entries()) {
			if (sent.length >= maxCandidates) break;
			if (!isPublic(url)) continue;
			const document = truncate(
				withoutAddresses(snippets && snippet ? `${title}\n${snippet}` : title),
				MAX_DOCUMENT_CHARS,
			);
			if (!document) continue;
			if (chars + document.length > maxChars) break;
			chars += document.length;
			sent.push(index);
			documents.push(document);
		}
		if (sent.length < 2) return skip("fewer than two results may be sent");

		/** Puts the sent results, best first, into the places they held; the others do not move. */
		const place = (ranked: readonly number[]): Ranking => {
			const placed = [...order];
			for (const [at, slot] of sent.entries()) placed[slot] = ranked[at]!;
			return { order: placed };
		};

		const now = Date.now();
		const known = recent.get(text);
		if (known && known.until > now && sent.every(index => known.positions.has(sources[index]!.url))) {
			const position = (index: number) => known.positions.get(sources[index]!.url)!;
			return place(sent.toSorted((a, b) => position(a) - position(b)));
		}

		if (budgetMs < 1) return skip("no time was left for it");
		if (now < restUntil) return skip("the rerank endpoint failed recently");
		if (!isServerReady(server)) return skip("an environment variable its headers name is not set");
		const today = new Date(now).toISOString().slice(0, 10);
		if (today !== day) {
			day = today;
			used = 0;
		}
		if (used >= maxPerDay) return skip(`the limit of ${maxPerDay} rerank requests a day is reached`);
		// Counted before sending: a request that fails may still be charged.
		used += 1;

		const timeout = AbortSignal.timeout(Math.ceil(Math.min(timeoutMs, budgetMs)));
		const either = AbortSignal.any([signal, timeout]);
		const failed = (reason: string): Ranking => {
			restUntil = Date.now() + REST_MS;
			return skip(reason);
		};
		let ranked: number[] | undefined;
		try {
			// Nothing the endpoint says is shown, so there is no text to clean of the key.
			const headers = resolveReferences(server, { keep: secret => secret, clean: value => value });
			const response = await fetchImpl(server.url, {
				method: "POST",
				headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
				body: JSON.stringify({ model, query: text, documents }),
				redirect: "manual",
				signal: either,
			});
			const body = await readBoundedBody(response, MAX_REPLY_BYTES, { signal: either });
			if (response.status !== 200) return failed(`the rerank endpoint answered HTTP ${response.status}`);
			if (body && !body.truncated) {
				ranked = readRanking(tryParseJson(new TextDecoder().decode(body.bytes)), sent.length);
			}
		} catch {
			signal.throwIfAborted();
			return failed(timeout.aborted ? "the rerank endpoint timed out" : "the rerank endpoint could not be reached");
		}
		if (!ranked) return failed("the rerank endpoint sent an unusable reply");

		const best = new Set(ranked.map(at => sent[at]!));
		// Results the endpoint left out follow the ranked ones in their old order.
		for (const index of sent) best.add(index);
		const full = [...best];
		recent.delete(text);
		recent.set(text, {
			until: Date.now() + REUSE_MS,
			positions: new Map(full.map((index, position) => [sources[index]!.url, position])),
		});
		if (recent.size > MAX_REUSED) recent.delete(recent.keys().next().value!);
		return place(full);
	};
}

/**
 * The configured reranker, if any. With `searchRerank.native` on, it is also
 * given to an omp that lets extensions order its own `web_search` results.
 */
export function registerReranker(host: SearchHost): Reranker | undefined {
	const problems: string[] = [];
	const config = parseRerankConfig(userConfigValue(SETTING), problems);
	for (const problem of problems) host.logger.error(`omp-search: ${problem}`);
	if (!config) return undefined;
	const rerank = createReranker(config);
	if (config.native) {
		host.registerSearchReranker?.(async ({ query, sources, signal }) => {
			try {
				const { order, skipped } = await rerank({ query, sources, signal });
				return skipped === undefined ? order : [];
			} catch {
				// Aborted: omp watches the same signal, and its results stand as they are.
				return [];
			}
		});
	}
	return rerank;
}
