/** The lookup providers: what each serves, needs and runs. */
import { serpApiCredential } from "../register";
import { lookupOsm } from "./osm";
import { lookupParallel } from "./parallel";
import { lookupSerpApi } from "./serpapi";
import type { LookupContext, LookupKind, LookupProviderId, LookupQuery, LookupResult } from "./types";

interface LookupProvider {
	label: string;
	kinds: readonly LookupKind[];
	/** The key it needs; a provider without one runs on the user's configured servers. */
	credential?: { id: string; env: string; url: string };
	run(query: LookupQuery, context: LookupContext): Promise<LookupResult>;
}

export const LOOKUP_PROVIDERS: Readonly<Record<LookupProviderId, LookupProvider>> = {
	parallel: {
		label: "Parallel",
		kinds: ["places", "shopping", "flights", "hotels", "images", "companies", "people"],
		credential: {
			id: "parallel",
			env: "PARALLEL_API_KEY",
			url: "https://platform.parallel.ai/settings?tab=api-keys",
		},
		run: lookupParallel,
	},
	serpapi: {
		label: "SerpApi",
		kinds: ["places", "reviews", "shopping", "flights", "hotels", "images", "jobs", "events", "news", "trends"],
		credential: serpApiCredential,
		run: lookupSerpApi,
	},
	osm: { label: "OpenStreetMap", kinds: ["places"], run: lookupOsm },
};
