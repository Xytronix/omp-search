/** JSON GET transport shared by the scholarly index adapters. */
import { fetchWithRetry, sleepUntil, tryParseJson, untilAborted } from "@oh-my-pi/pi-utils";
import { SearchProviderError } from "../../search/types";
import { readLimitedText } from "../../search/utils";
import type { SourceContext } from "./types";

interface Pace { next: number; ready: Promise<void> }
const pools = new Map<string, Pace>();

/** Each index shares a cancellable queue across standalone and aggregate calls. */
export async function waitForPaperSlot(pool: string, intervalMs: number, signal: AbortSignal): Promise<void> {
	let pace = pools.get(pool);
	if (!pace) {
		pace = { next: 0, ready: Promise.resolve() };
		pools.set(pool, pace);
	}
	const previous = pace.ready;
	const turn = Promise.withResolvers<void>();
	pace.ready = previous.then(() => turn.promise);
	try {
		await untilAborted(signal, previous);
		await sleepUntil(pace.next, signal);
		signal.throwIfAborted();
		pace.next = Date.now() + intervalMs;
	} finally {
		turn.resolve();
	}
}

export function resetPaperSlotsForTests(): void {
	pools.clear();
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
const MAX_ERROR_CHARS = 200;
/** A 429 is retried once when the index asks for at most this wait; longer waits fail the index for this call. */
const MAX_RETRY_WAIT_MS = 3_000;
/** Wait before the single retry of a transport failure, or of a 429 that names no delay. */
const DEFAULT_RETRY_WAIT_MS = 1_000;

/**
 * GET `url` and parse its JSON body.
 *
 * Resolves `undefined` on 404 (an unknown DOI or work id is an empty answer,
 * not a failure). A 429 is retried once after the index's `Retry-After` when
 * that fits {@link MAX_RETRY_WAIT_MS}, and a transport failure (the request
 * never got a response) once after {@link DEFAULT_RETRY_WAIT_MS}; the fan-out
 * deadline bounds the rest.
 *
 * # Errors
 * {@link SearchProviderError} tagged `papers`, naming `label`, for any other
 * non-2xx status or an unparsable body. A second transport failure rejects
 * with that failure; an abort rejects with `Request was aborted`.
 */
export async function getJson<T>(
	label: string,
	url: string,
	context: SourceContext,
	headers: Record<string, string> = {},
): Promise<T | undefined> {
	const response = await fetchWithRetry(url, {
		headers: { Accept: "application/json", ...headers },
		redirect: "error",
		signal: context.signal,
		fetch: context.fetch,
		maxAttempts: 2,
		maxDelayMs: MAX_RETRY_WAIT_MS,
		defaultDelayMs: DEFAULT_RETRY_WAIT_MS,
		shouldRetryResponse: r => r.status === 429,
	});
	if (response.ok) {
		const data = tryParseJson<T>(await readLimitedText(response, "papers", MAX_RESPONSE_BYTES));
		if (data === undefined || data === null) {
			throw new SearchProviderError("papers", `${label} returned invalid JSON`, 502);
		}
		return data;
	}
	if (response.status === 404) return undefined;
	const body = await readLimitedText(response, "papers", MAX_ERROR_BYTES, true);
	// JSON error bodies (`{"message": …}`, `{"error": …}`) reduce to their message.
	const error = tryParseJson<{ message?: unknown; error?: unknown }>(body);
	const message = typeof error?.message === "string" ? error.message : error?.error;
	const detail = (typeof message === "string" ? message : body).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS);
	throw new SearchProviderError(
		"papers",
		`${label} HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
		response.status,
	);
}

/** `User-Agent` naming the client and, when configured, the contact address polite pools key on. */
export function userAgent(email: string | undefined): string {
	return email ? `oh-my-pi (mailto:${email})` : "oh-my-pi";
}
