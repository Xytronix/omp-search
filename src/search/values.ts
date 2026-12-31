/** Readers for untyped JSON values, shared by the source adapters and MCP engines. */
import { normalizeHttpUrl } from "./utils";

export { asRecord } from "@oh-my-pi/pi-utils";

const MAX_URL_CHARS = 2_048;

/** An absolute http(s) URL of at most {@link MAX_URL_CHARS} characters, normalized. */
export function httpUrl(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= MAX_URL_CHARS ? normalizeHttpUrl(value) : undefined;
}

/** Append an item unless its URL was already collected. */
export function pushUnique<T extends { url: string }>(items: T[], seen: Set<string>, item: T): void {
	if (seen.has(item.url)) return;
	seen.add(item.url);
	items.push(item);
}
