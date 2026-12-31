import { SearchProviderError } from "./search/types";

const URLS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

export interface Guard {
	/** Remembers a secret so {@link clean} removes it; returns it unchanged. */
	keep(secret: string): string;
	/** `text` without the kept secrets and without addresses. */
	clean(text: string): string;
}

/**
 * Runs a search so that its failure can be shown and logged safely: messages
 * lose the keys `run` kept and every address (a refused connection names the
 * full request URL). Cancellation and timeouts pass through unchanged.
 */
export async function guardErrors<T>(provider: string, label: string, run: (guard: Guard) => Promise<T>): Promise<T> {
	const secrets = new Set<string>();
	const clean = (text: string): string => {
		// Addresses first: a key replaced inside one would end the match there and leave the rest.
		text = text.replace(URLS, "<address>");
		for (const secret of secrets) text = text.replaceAll(secret, "<redacted>");
		return text;
	};
	const keep = (secret: string): string => {
		if (secret) secrets.add(secret);
		return secret;
	};
	try {
		return await run({ keep, clean });
	} catch (error) {
		if (!(error instanceof Error)) throw new SearchProviderError(provider, `${label} search failed`);
		if (error.name === "AbortError" || error.name === "TimeoutError") throw error;
		const message = clean(error.message);
		if (error instanceof SearchProviderError) throw new SearchProviderError(provider, message, error.status);
		const status = "status" in error && typeof error.status === "number" ? error.status : undefined;
		throw new SearchProviderError(provider, `${label} search failed: ${message}`, status);
	}
}
