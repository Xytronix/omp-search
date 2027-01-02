/**
 * Context7 library documentation. The query starts with a library, then asks
 * the question: `/owner/repo[/version]` is read directly (`GET /v2/context`),
 * a plain name is resolved first (`GET /v2/libs/search`).
 * https://context7.com/docs/api-guide.md
 */
import { tryParseJson } from "@oh-my-pi/pi-utils";
import { type Guard, guardErrors } from "../guard";
import { type SearchParams, SearchProviderError, type SearchResponse, type SearchSource } from "../search/types";
import {
	clampNumResults,
	classifyProviderHttpError,
	normalizeSearchText,
	readLimitedText,
	withHardTimeout,
} from "../search/utils";
import { asRecord, httpUrl, pushUnique } from "../search/values";

const SITE_URL = "https://context7.com";
const API_URL = `${SITE_URL}/api/v2`;
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 50;
/** The API's limit for `query`, `libraryName` and `libraryId` alike. */
const MAX_PARAM_CHARS = 500;
const MAX_ANSWER_CHARS = 50_000;
const MAX_SNIPPET_CHARS = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_ERROR_CHARS = 300;

/** `/owner/repo` or `/<source>/<id>`, optionally with `/<version>` or `@<version>`. */
const LIBRARY_ID = /^\/[^/\s]+\/[^/\s]+(?:[/@][^/\s]+)?$/;
/** A library, quoted when its name has spaces, and the question after it. */
const LIBRARY_AND_QUESTION = /^(?:["“”]([^"“”]+)["“”]|(\S+))\s*([^]*)$/;

interface LibraryQuery {
	library: string;
	isId: boolean;
	/** Text sent as `query`. */
	question: string;
}

/** Reads the raw query: the search-operator parser would drop words such as `--watch` from the question. */
function parseLibraryQuery(raw: string): LibraryQuery {
	const invalid = (message: string) => new SearchProviderError("context7", message, 400);
	const match = LIBRARY_AND_QUESTION.exec(raw.trim());
	const library = (match?.[1] ?? match?.[2] ?? "").trim().replace(/[:,]+$/, "");
	const rest = match?.[3]?.trim();
	if (!library || !rest) {
		throw invalid("Context7 needs a library name or /owner/repo ID followed by a question");
	}
	const isId = library.startsWith("/");
	if (isId && !LIBRARY_ID.test(library)) {
		throw invalid("Context7 library IDs look like /owner/repo, /owner/repo/version or /owner/repo@version");
	}
	// Context7 reads a version written next to the product's name (`Next.js 15`), so a plain name stays in the question.
	const question = isId ? rest : `${library} ${rest}`;
	if (library.length > MAX_PARAM_CHARS || question.length > MAX_PARAM_CHARS) {
		throw invalid(`Context7 library IDs and questions are limited to ${MAX_PARAM_CHARS} characters`);
	}
	return { library, isId, question };
}

/** Names a failure by Context7's `error` code, then by status. */
function httpError(response: Response, body: string, guard: Guard): SearchProviderError {
	const data = asRecord(tryParseJson<unknown>(body));
	const fail = (message: string, status = response.status) => new SearchProviderError("context7", message, status);
	switch (data?.error) {
		case "no_libraries_found":
			return fail("Context7 found no matching library", 204);
		case "no_relevant_snippets":
		case "no_snippets_found":
			return fail("Context7 found no matching documentation in this library", 204);
		case "library_not_finalized":
			return fail("Context7 is still processing this library; try again later", 503);
		case "library_redirected": {
			const target = data?.redirectUrl;
			const moved = typeof target === "string" && target.length <= MAX_PARAM_CHARS && LIBRARY_ID.test(target);
			return fail(`Context7 library has moved${moved ? ` to ${target}` : ""}`);
		}
		case "spending_limit_exceeded":
			return fail("Context7 monthly spending limit reached");
		case "access_denied":
			return fail("Context7 teamspace does not allow this library");
		case "api_keys_disabled":
		case "api_key_admins_only":
			return fail("Context7 teamspace does not accept this API key");
	}
	if (response.status === 429) {
		const seconds = /^\d+$/.exec(response.headers.get("retry-after") ?? "")?.[0];
		return fail(`Context7 rate limit reached${seconds ? `; retry after ${seconds}s` : ""}`);
	}
	// Without the body: a message that mentions a quota would read as exhausted credits.
	const classified = classifyProviderHttpError("context7", response.status, "");
	if (classified) return classified;
	// Cut only after the key and addresses are out, so no part of them survives at the cut.
	const detail = guard.clean(normalizeSearchText(data?.message) ?? "").slice(0, MAX_ERROR_CHARS);
	return fail(`Context7 error (${response.status})${detail ? `: ${detail}` : ""}`);
}

interface Passage {
	rank: number;
	title: string;
	url?: string;
	snippet?: string;
	text: string;
}

function passage(rank: unknown, title: string, url: string | undefined, summary: string | undefined, body: string): Passage {
	return {
		rank: typeof rank === "number" ? rank : Number.MAX_SAFE_INTEGER,
		title,
		url,
		snippet: summary?.slice(0, MAX_SNIPPET_CHARS),
		text: `### ${title}\n${url ? `Source: ${url}\n` : ""}\n${body}`,
	};
}

/** A fenced block whose fence is longer than any run of backticks in `code`. */
function codeBlock(code: string, language = ""): string {
	const longest = (code.match(/`+/g) ?? []).reduce((length, run) => Math.max(length, run.length), 2);
	const fence = "`".repeat(longest + 1);
	return `${fence}${language}\n${code}\n${fence}`;
}

function codePassage(raw: unknown): Passage | undefined {
	const data = asRecord(raw);
	const description = normalizeSearchText(data?.codeDescription);
	const parts = description ? [description] : [];
	const examples = data?.codeList;
	for (const item of Array.isArray(examples) ? examples : []) {
		const example = asRecord(item);
		const code = example?.code;
		if (typeof code === "string" && code.trim()) {
			parts.push(codeBlock(code.trimEnd(), normalizeSearchText(example?.language)));
		}
	}
	if (parts.length === 0) return undefined;
	const title = normalizeSearchText(data?.codeTitle) ?? normalizeSearchText(data?.pageTitle) ?? "Code example";
	return passage(data?.rank, title, httpUrl(data?.codeId), description, parts.join("\n\n"));
}

function infoPassage(raw: unknown): Passage | undefined {
	const data = asRecord(raw);
	const content = data?.content;
	if (typeof content !== "string" || !content.trim()) return undefined;
	const title = normalizeSearchText(data?.breadcrumb) ?? "Documentation";
	return passage(data?.rank, title, httpUrl(data?.pageId), normalizeSearchText(content), content.trim());
}

/** Says when the documentation is not for the version asked about. */
function versionNote(raw: unknown): string | undefined {
	const version = asRecord(raw);
	const requested = normalizeSearchText(version?.requested);
	const noMatchIn = normalizeSearchText(version?.noMatchIn);
	if (!noMatchIn && (!requested || version?.status !== "unverified")) return undefined;
	const served = normalizeSearchText(version?.served) ?? normalizeSearchText(version?.currentVersion);
	const shown = served ? `the documentation for ${served}` : "the library's current documentation";
	const reason = noMatchIn ? `${noMatchIn} has no match for this question` : `${requested} was requested`;
	return `Version note: ${reason}; this is ${shown}.`;
}

/**
 * Library documentation for a question, with the passages in `answer` and their pages in `sources`.
 *
 * @throws {SearchProviderError} without the key or any address in its message; 400 for a query without
 * a library and a question, 204 when nothing matched. Cancellation and timeouts reject with the signal's own error.
 */
export async function searchContext7(params: SearchParams, apiKey: string): Promise<SearchResponse> {
	return guardErrors("context7", "Context7", async guard => {
		const key = guard.keep(apiKey.trim());
		if (!key) throw new SearchProviderError("context7", "Context7 needs an API key", 401);
		const { library, isId, question } = parseLibraryQuery(params.query);
		const limit = Math.floor(
			clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
		);
		// One deadline for both requests.
		const signal = withHardTimeout(params.signal, params.timeoutMs);
		const invalid = () => new SearchProviderError("context7", "Context7 returned an invalid response", 502);

		const get = async (path: string, query: Record<string, string>) => {
			const response = await (params.fetch ?? fetch)(`${API_URL}${path}?${new URLSearchParams(query)}`, {
				headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
				// The key goes to this address only; a moved library answers 301 with a JSON body.
				redirect: "manual",
				signal,
			});
			// 202 is also a failure: the library is not ready.
			if (response.status !== 200) {
				throw httpError(response, await readLimitedText(response, "context7", MAX_ERROR_BYTES, true), guard);
			}
			const data = asRecord(tryParseJson<unknown>(await readLimitedText(response, "context7", MAX_RESPONSE_BYTES)));
			if (!data) throw invalid();
			return data;
		};

		let libraryId = library;
		if (!isId) {
			const { results } = await get("/libs/search", { libraryName: library, query: question });
			if (!Array.isArray(results)) throw invalid();
			if (results.length === 0) throw new SearchProviderError("context7", "Context7 found no matching library", 204);
			// Best match first.
			const id = asRecord(results[0])?.id;
			if (typeof id !== "string" || !LIBRARY_ID.test(id)) throw invalid();
			libraryId = id;
		}

		// The reply's `rules` are instructions for agents, not documentation, and are left out.
		const data = await get("/context", { libraryId, query: question, type: "json" });
		const { codeSnippets, infoSnippets } = data;
		if (!Array.isArray(codeSnippets) || !Array.isArray(infoSnippets)) throw invalid();
		const passages = [...codeSnippets.map(codePassage), ...infoSnippets.map(infoPassage)]
			.filter(found => found !== undefined)
			.sort((a, b) => a.rank - b.rank)
			.slice(0, limit);
		if (passages.length === 0) {
			throw new SearchProviderError("context7", "Context7 found no matching documentation in this library", 204);
		}

		// The served library differs from the requested one when it has moved.
		if (typeof data.libraryId === "string" && LIBRARY_ID.test(data.libraryId)) libraryId = data.libraryId;
		const note = versionNote(data.version);
		const parts = [`Library: ${libraryId}${note ? `\n${note}` : ""}`];
		const sources: SearchSource[] = [];
		const seen = new Set<string>();
		let room = MAX_ANSWER_CHARS;
		for (const { title, url, snippet, text } of passages) {
			// Later passages are dropped whole; only a first one that is too long by itself is cut.
			if (text.length > room && parts.length > 1) break;
			parts.push(text.slice(0, room));
			room -= text.length;
			if (url) pushUnique(sources, seen, { title, url, snippet });
		}
		// A library ID without its version is the path of the library's page.
		if (sources.length === 0) {
			sources.push({ title: libraryId, url: `${SITE_URL}${libraryId.replace(/^(\/[^/]+\/[^/@]+).*$/, "$1")}` });
		}
		return {
			provider: "context7",
			answer: parts.join("\n\n"),
			sources,
			usage: { searchRequests: isId ? 1 : 2 },
			authMode: "api_key",
		};
	});
}
