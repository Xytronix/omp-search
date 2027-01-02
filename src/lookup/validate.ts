/**
 * Checks a lookup's arguments before a key is read or a request is sent. An
 * argument the lookup would have to ignore is an error: dropping it would
 * answer another question than the one asked.
 */
import { SearchProviderError } from "../search/types";
import { LOOKUP_PROVIDERS } from "./providers";
import { LOOKUP_PROVIDER_IDS, type LookupKind, type LookupParams, type LookupQuery } from "./types";
import { COUNTRY } from "./values";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;
const MAX_TREND_TERMS = 5;

const TEXT_FIELDS = [
	"query",
	"location",
	"origin",
	"destination",
	"depart",
	"return",
	"checkin",
	"checkout",
] as const;
type TextField = (typeof TEXT_FIELDS)[number];
type Field = TextField | "guests";

const TEXT_WITH_LOCATION = { needs: ["query"], takes: ["location"] } as const;
const TEXT_ONLY = { needs: ["query"], takes: [] } as const;

const FIELDS: Readonly<Record<LookupKind, { needs: readonly TextField[]; takes: readonly Field[] }>> = {
	places: TEXT_WITH_LOCATION,
	reviews: TEXT_ONLY,
	shopping: TEXT_WITH_LOCATION,
	flights: { needs: ["origin", "destination", "depart"], takes: ["return", "guests"] },
	hotels: { needs: ["location", "checkin", "checkout"], takes: ["guests"] },
	images: TEXT_WITH_LOCATION,
	companies: TEXT_ONLY,
	people: TEXT_ONLY,
	jobs: TEXT_WITH_LOCATION,
	events: TEXT_WITH_LOCATION,
	news: TEXT_WITH_LOCATION,
	trends: TEXT_WITH_LOCATION,
};

const COUNTRY_OR_REGION = /^[a-z]{2}(?:-[a-z0-9]{1,3})?$/i;
const AIRPORTS = /^[A-Z]{3}(?:,[A-Z]{3})*$/;

function isCalendarDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	// A day the month does not have is either invalid or rolls over into the next month.
	return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

const quoted = (fields: readonly string[]): string => fields.map(field => `\`${field}\``).join(", ");

/**
 * The normalized query, with a note when the limit was reduced.
 *
 * # Errors
 * {@link SearchProviderError} with status 400 that says what to change.
 */
export function validateLookup(params: LookupParams): { query: LookupQuery; warnings: string[] } {
	const { provider, kind, guests } = params;
	const fail: (message: string) => never = message => {
		throw new SearchProviderError(provider, message, 400);
	};

	const { label, kinds } = LOOKUP_PROVIDERS[provider];
	if (!kinds.includes(kind)) {
		const others = LOOKUP_PROVIDER_IDS.filter(id => LOOKUP_PROVIDERS[id].kinds.includes(kind));
		fail(`${label} does not serve ${kind}; use provider ${others.join(" or ")}.`);
	}

	const text: Partial<Record<TextField, string>> = {};
	for (const field of TEXT_FIELDS) {
		const value = params[field]?.trim();
		if (value) text[field] = value;
	}
	const { needs, takes } = FIELDS[kind];
	const known: readonly Field[] = [...needs, ...takes];
	const given: Field[] = TEXT_FIELDS.filter(field => text[field] !== undefined);
	if (guests !== undefined) given.push("guests");
	const missing = needs.filter(field => text[field] === undefined);
	if (missing.length > 0) fail(`A ${kind} lookup needs ${quoted(missing)}.`);
	const extra = given.filter(field => !known.includes(field));
	if (extra.length > 0) fail(`A ${kind} lookup does not take ${quoted(extra)}, only ${quoted(known)}.`);

	for (const field of ["depart", "return", "checkin", "checkout"] as const) {
		const value = text[field];
		if (value !== undefined && !isCalendarDate(value)) {
			fail(`\`${field}\` must be a calendar date as YYYY-MM-DD, not "${value}".`);
		}
	}
	if (guests !== undefined && !(Number.isInteger(guests) && guests >= 1)) {
		fail("`guests` must be a whole number of adults, at least 1.");
	}
	const requested = params.limit ?? DEFAULT_LIMIT;
	if (!(Number.isInteger(requested) && requested >= 1)) fail("`limit` must be a whole number, at least 1.");
	const limit = Math.min(requested, MAX_LIMIT);
	const warnings = requested > MAX_LIMIT ? [`a lookup returns at most ${MAX_LIMIT} results`] : [];

	if (kind === "flights") {
		const airports = (field: "origin" | "destination"): string => {
			const codes = text[field]!.replace(/\s+/g, "").toUpperCase();
			if (!AIRPORTS.test(codes)) {
				fail(`\`${field}\` must be IATA airport codes such as FRA or JFK,EWR, not "${text[field]}".`);
			}
			return codes;
		};
		const depart = text.depart!;
		if (text.return !== undefined && text.return < depart) fail("`return` must not be before `depart`.");
		return {
			query: {
				kind,
				origin: airports("origin"),
				destination: airports("destination"),
				depart,
				return: text.return,
				guests,
				limit,
			},
			warnings,
		};
	}
	if (kind === "hotels") {
		const checkin = text.checkin!;
		const checkout = text.checkout!;
		if (checkout <= checkin) fail("`checkout` must be after `checkin`.");
		return { query: { kind, location: text.location!, checkin, checkout, guests, limit }, warnings };
	}

	let query = text.query!;
	const { location } = text;
	if (kind === "trends") {
		const terms = query.split(",").flatMap(term => term.trim() || []);
		if (terms.length === 0 || terms.length > MAX_TREND_TERMS) {
			fail(`A trends lookup compares 1 to ${MAX_TREND_TERMS} comma-separated terms.`);
		}
		query = terms.join(",");
		if (location && !COUNTRY_OR_REGION.test(location)) {
			fail(`\`location\` of a trends lookup must be a country or region code such as DE or US-CA, not "${location}".`);
		}
	}
	if ((kind === "images" || kind === "news") && location && !COUNTRY.test(location)) {
		fail(`\`location\` of a ${kind} lookup must be a 2-letter country code, not "${location}".`);
	}
	return { query: { kind, query, location, limit }, warnings };
}
