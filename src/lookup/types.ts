/** Shapes shared by the `omp_lookup` tool and its providers. */

export const LOOKUP_KINDS = [
	"places",
	"reviews",
	"shopping",
	"flights",
	"hotels",
	"images",
	"companies",
	"people",
	"jobs",
	"events",
	"news",
	"trends",
] as const;
export type LookupKind = (typeof LOOKUP_KINDS)[number];

export const LOOKUP_PROVIDER_IDS = ["parallel", "serpapi", "osm"] as const;
export type LookupProviderId = (typeof LOOKUP_PROVIDER_IDS)[number];

/** The tool's arguments as the model sends them. */
export interface LookupParams {
	provider: LookupProviderId;
	kind: LookupKind;
	query?: string;
	location?: string;
	origin?: string;
	destination?: string;
	depart?: string;
	return?: string;
	checkin?: string;
	checkout?: string;
	guests?: number;
	limit?: number;
}

export interface FlightQuery {
	kind: "flights";
	/** Upper-case IATA codes, comma-separated. */
	origin: string;
	destination: string;
	depart: string;
	return?: string;
	guests?: number;
	limit: number;
}

export interface HotelQuery {
	kind: "hotels";
	location: string;
	checkin: string;
	checkout: string;
	guests?: number;
	limit: number;
}

export interface TextQuery {
	kind: Exclude<LookupKind, "flights" | "hotels">;
	query: string;
	location?: string;
	limit: number;
}

/** Arguments that passed `validateLookup`. */
export type LookupQuery = FlightQuery | HotelQuery | TextQuery;

export interface LookupItem {
	title: string;
	url?: string;
	/** Id a later lookup takes as its query, such as `place_id:…` for reviews. */
	id?: string;
	description?: string;
	price?: number;
	/** ISO 4217 code; absent when the provider's price does not settle it. */
	currency?: string;
	/** A score out of 5, or the provider's own tier such as `great`. */
	rating?: number | string;
	reviews?: number;
	address?: string;
	lat?: number;
	lng?: number;
	phone?: string;
	/** Flight times, opening hours, stay or publication dates. */
	times?: string;
	/** Page an image appears on. */
	page?: string;
	/** Who offers or published the item: merchant, airline, employer, outlet. */
	source: string;
}

export interface LookupResult {
	items: LookupItem[];
	warnings?: string[];
	/** The provider's id for the request, for its support or billing pages. */
	requestId?: string;
}

/** Servers the user named under `providers.structuredLookup`. */
export interface LookupConfig {
	nominatimUrl?: string;
	overpassUrl?: string;
}

export interface LookupContext {
	config: LookupConfig;
	signal: AbortSignal;
	timeoutMs: number;
	/** Runs `attempt` with the provider's key, again with a refreshed one when the key is refused. */
	withApiKey<T>(attempt: (apiKey: string) => Promise<T>): Promise<T>;
}
