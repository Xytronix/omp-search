/** One result list from several engines' ranked lists. */
import type { SearchSource } from "./types";

const TRACKING = /^(?:utm_\w+|gclid|fbclid|msclkid)$/i;

/**
 * Key two addresses of the same page share: without scheme, `www.`, trailing
 * slash, fragment and tracking parameters. For comparison only; results keep
 * the address an engine gave.
 */
export function pageKey(address: string): string {
	let url: URL;
	try {
		url = new URL(address);
	} catch {
		return address;
	}
	for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
	const port = url.port && `:${url.port}`;
	return `${url.hostname.replace(/^www\./, "")}${port}${url.pathname.replace(/\/$/, "")}${url.search}`;
}

interface Merged {
	source: SearchSource;
	engines: number;
	bestRank: number;
}

/**
 * Pages more engines found come first, then those ranked higher; ties keep the
 * order of `lists`. Title and address always come from the same result, the one
 * ranked best, so a citation never mixes two engines.
 */
export function mergeSources(lists: Iterable<readonly SearchSource[]>): SearchSource[] {
	const pages = new Map<string, Merged>();
	for (const list of lists) {
		const counted = new Set<string>();
		for (const [rank, source] of list.entries()) {
			const key = pageKey(source.url);
			const known = pages.get(key);
			if (!known) {
				pages.set(key, { source: { ...source }, engines: 1, bestRank: rank });
				counted.add(key);
				continue;
			}
			// An engine that lists a page twice still counts once.
			if (!counted.has(key)) known.engines += 1;
			counted.add(key);
			const { source: kept } = known;
			if (rank < known.bestRank) {
				known.bestRank = rank;
				kept.title = source.title;
				kept.url = source.url;
			}
			if ((source.snippet?.length ?? 0) > (kept.snippet?.length ?? 0)) kept.snippet = source.snippet;
			if (kept.publishedDate === undefined && kept.ageSeconds === undefined) {
				kept.publishedDate = source.publishedDate;
				kept.ageSeconds = source.ageSeconds;
			}
			kept.author ??= source.author;
		}
	}
	return [...pages.values()]
		.sort((a, b) => b.engines - a.engines || a.bestRank - b.bestRank)
		.map(({ source }) => source);
}
