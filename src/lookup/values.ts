/** Field readers and the JSON transport of the lookup providers. */
import { asRecord, readBoundedBody, truncate, tryParseJson } from "@oh-my-pi/pi-utils";
import { SearchProviderError } from "../search/types";
import { normalizeSearchText } from "../search/utils";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_ERROR_CHARS = 300;
const MAX_TEXT_CHARS = 300;

/** ISO 3166-1 alpha-2 country code. */
export const COUNTRY = /^[a-z]{2}$/i;

/** Whitespace-folded text of a field, cut at `max` characters. */
export function text(value: unknown, max = MAX_TEXT_CHARS): string | undefined {
	const folded = normalizeSearchText(value);
	return folded && truncate(folded, max);
}

export function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The parts that are present, joined; `undefined` when none is. */
export function join(parts: readonly (string | undefined)[], separator = " · "): string | undefined {
	return parts.filter(Boolean).join(separator) || undefined;
}

export function duration(minutes: unknown): string | undefined {
	const value = num(minutes);
	if (value === undefined) return undefined;
	const total = Math.round(value);
	return `${Math.floor(total / 60)}h ${total % 60}m`;
}

function errorDetail(body: string): string {
	const payload = asRecord(tryParseJson(body));
	const nested = asRecord(payload?.error);
	const messages = [payload?.message, payload?.detail, payload?.error, nested?.message, nested?.detail];
	return messages.map(normalizeSearchText).find(Boolean) ?? normalizeSearchText(body) ?? "empty response";
}

/**
 * Requests a JSON object or array. Redirects are refused, so neither the query
 * nor a key reaches a server the user did not choose.
 *
 * # Errors
 * {@link SearchProviderError} for a non-2xx status, an oversized body or
 * anything but JSON. `secret` is removed from the message before it is cut.
 */
export async function fetchJson(
	provider: string,
	service: string,
	url: string,
	init: RequestInit,
	secret?: string,
): Promise<object> {
	const response = await fetch(url, { ...init, redirect: "error" });
	const body = await readBoundedBody(response, response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BYTES);
	const content = body ? new TextDecoder().decode(body.bytes) : "";
	if (!response.ok) {
		const detail = errorDetail(content);
		const safe = secret ? detail.replaceAll(secret, "<redacted>") : detail;
		throw new SearchProviderError(
			provider,
			`${service} error (${response.status}): ${truncate(safe, MAX_ERROR_CHARS)}`,
			response.status,
		);
	}
	if (body?.truncated) throw new SearchProviderError(provider, `${service} response exceeded 4 MiB`, 502);
	const value = tryParseJson(content);
	if (typeof value !== "object" || value === null) {
		throw new SearchProviderError(provider, `${service} returned invalid JSON`, 502);
	}
	return value;
}
