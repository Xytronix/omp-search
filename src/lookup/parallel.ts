/**
 * Parallel's vertical search APIs: places, shopping, flights, hotels, images
 * and the FindAll entity search for companies and people.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { serpApiRecords as records } from "../providers/serpapi";
import { SearchProviderError } from "../search/types";
import { httpUrl } from "../search/values";
import type { LookupContext, LookupItem, LookupQuery, LookupResult } from "./types";
import { COUNTRY, duration, fetchJson, join, num, text } from "./values";

const API_URL = "https://api.parallel.ai";
/** Smallest `match_limit` of the entity search. */
const MIN_ENTITY_MATCHES = 5;
const MAX_AMENITIES = 6;

type Entry = Record<string, unknown>;

interface Plan {
	path: string;
	body: object;
	/** Field of the reply that holds the results; default `results`. */
	list?: string;
	item(entry: Entry): LookupItem | undefined;
}

/** Refuses what the shopping search cannot express, instead of leaving it out of the request. */
function checkShopping(query: string, location: string | undefined): void {
	if (/(?:^|\s)site:/i.test(query)) {
		throw new SearchProviderError("parallel", "Parallel shopping takes no `site:`; use provider serpapi for an Amazon store.", 400);
	}
	if (location && !COUNTRY.test(location)) {
		throw new SearchProviderError(
			"parallel",
			`Parallel shopping takes a 2-letter country code as \`location\`, not "${location}".`,
			400,
		);
	}
}

function planParallel(query: LookupQuery): Plan {
	const settings = { max_results: query.limit };
	switch (query.kind) {
		case "places":
			return {
				path: "/v1/places/search",
				body: { query: query.query, location: query.location, advanced_settings: settings },
				item: placeItem,
			};
		case "shopping":
		case "images": {
			if (query.kind === "shopping") checkShopping(query.query, query.location);
			return {
				path: `/v1/${query.kind}/search`,
				body: {
					search_queries: [query.query],
					objective: query.query,
					advanced_settings: { ...settings, location: query.location?.toUpperCase() },
				},
				item: query.kind === "shopping" ? shoppingItem : imageItem,
			};
		}
		case "flights":
			return {
				path: "/v1/flights/search",
				body: {
					origins: query.origin.split(","),
					destinations: query.destination.split(","),
					departure_date: query.depart,
					return_date: query.return,
					adults: query.guests,
					advanced_settings: settings,
				},
				item: flightItem,
			};
		case "hotels":
			return {
				path: "/v1/hotels/search",
				body: {
					location: query.location,
					check_in_date: query.checkin,
					check_out_date: query.checkout,
					adults: query.guests,
					advanced_settings: settings,
				},
				item: hotelItem,
			};
		case "companies":
		case "people":
			return {
				path: "/v1beta/findall/entity-search",
				body: {
					entity_type: query.kind,
					objective: query.query,
					match_limit: Math.max(query.limit, MIN_ENTITY_MATCHES),
				},
				list: "entities",
				item: entityItem,
			};
		default:
			throw new SearchProviderError("parallel", `Parallel does not serve ${query.kind}.`, 400);
	}
}

const hostOf = (url: string | undefined): string | undefined => url && new URL(url).hostname.replace(/^www\./, "");
const words = (value: unknown): string | undefined => text(value)?.replaceAll("_", " ");

const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

/** `open now; Mon 11:30-22:00; Tue closed`, naming only the days the reply covers. */
function openingHours(place: Entry): string | undefined {
	const hours = asRecord(place.opening_hours) ?? {};
	const days = WEEKDAYS.filter(day => Array.isArray(hours[day])).map(day => {
		const spans = records(hours[day]).map(span => join([text(span.opens), text(span.closes)], "-"));
		return `${day[0].toUpperCase()}${day.slice(1, 3)} ${join(spans, ", ") ?? "closed"}`;
	});
	const now = place.open_now === true ? "open now" : place.open_now === false ? "closed now" : undefined;
	return join([now, ...days], "; ");
}

function placeItem(place: Entry): LookupItem | undefined {
	const title = text(place.name);
	if (!title) return undefined;
	const url = httpUrl(place.url);
	const priceLevel = num(place.price_level);
	const distance = num(place.distance_km);
	return {
		title,
		url,
		description: join([
			priceLevel === undefined ? undefined : `price level ${priceLevel}`,
			distance === undefined ? undefined : `${distance} km away`,
			text(place.description),
		]),
		rating: num(place.rating) ?? text(place.rating),
		address: text(place.address),
		lat: num(place.latitude),
		lng: num(place.longitude),
		phone: text(place.phone),
		times: openingHours(place),
		source: hostOf(url) ?? "Parallel",
	};
}

function shoppingItem(product: Entry): LookupItem | undefined {
	const url = httpUrl(product.url);
	const title = text(product.title);
	if (!url || !title) return undefined;
	const original = num(product.original_price);
	return {
		title,
		url,
		description: join([
			text(product.brand),
			words(product.condition),
			words(product.availability),
			original === undefined ? undefined : `was ${original}`,
			text(product.description),
		]),
		price: num(product.price),
		currency: text(product.currency),
		rating: num(product.rating),
		reviews: num(product.review_count),
		source: text(product.merchant) ?? hostOf(url)!,
	};
}

interface Leg {
	route: string;
	times: string;
	airlines: (string | undefined)[];
	numbers: (string | undefined)[];
}

function flightLeg(value: unknown): Leg | undefined {
	const leg = asRecord(value);
	if (!leg) return undefined;
	const stops = num(leg.stops);
	const segments = records(leg.segments);
	return {
		route: `${text(leg.departure_airport) ?? "?"} → ${text(leg.arrival_airport) ?? "?"}`,
		times: join(
			[
				`${text(leg.departure_time) ?? "?"} → ${text(leg.arrival_time) ?? "?"}`,
				duration(leg.duration_minutes),
				stops === undefined ? undefined : stops === 0 ? "nonstop" : `${stops} stop${stops === 1 ? "" : "s"}`,
			],
			", ",
		)!,
		airlines: segments.map(segment => text(segment.airline)),
		numbers: segments.map(segment => text(segment.flight_number)),
	};
}

function flightItem(itinerary: Entry): LookupItem | undefined {
	const outbound = flightLeg(itinerary.outbound);
	if (!outbound) return undefined;
	const inbound = flightLeg(itinerary.inbound);
	const legs = inbound ? [outbound, inbound] : [outbound];
	const url = httpUrl(itinerary.url);
	const price = num(itinerary.price);
	return {
		title: join([legs.map(leg => leg.route).join(" / "), join(legs.flatMap(leg => leg.numbers), ", ")])!,
		url,
		price,
		// The API quotes fares in US dollars unless it says otherwise.
		currency: price === undefined ? undefined : (text(itinerary.currency) ?? "USD"),
		times: inbound ? `out ${outbound.times}; back ${inbound.times}` : outbound.times,
		source: join([...new Set(legs.flatMap(leg => leg.airlines))], ", ") ?? hostOf(url) ?? "Parallel",
	};
}

function hotelItem(hotel: Entry): LookupItem | undefined {
	const title = text(hotel.name);
	if (!title) return undefined;
	const url = httpUrl(hotel.url);
	const stars = num(hotel.hotel_class);
	const nightly = num(hotel.price_per_night);
	const total = num(hotel.total_price);
	const checkIn = text(hotel.check_in_time);
	const checkOut = text(hotel.check_out_time);
	const amenities = Array.isArray(hotel.amenities) ? hotel.amenities.slice(0, MAX_AMENITIES) : [];
	return {
		title,
		url,
		description: join([
			words(hotel.property_type),
			stars === undefined ? undefined : `${stars} stars`,
			nightly === undefined ? undefined : "price per night",
			total === undefined ? undefined : `total ${total}`,
			hotel.free_cancellation === true ? "free cancellation" : undefined,
			join(amenities.map(amenity => words(amenity)), ", "),
		]),
		price: nightly,
		currency: text(hotel.currency),
		rating: num(hotel.rating) ?? text(hotel.rating),
		address: text(hotel.address),
		lat: num(hotel.latitude),
		lng: num(hotel.longitude),
		times: join([checkIn && `check-in ${checkIn}`, checkOut && `check-out ${checkOut}`]),
		source: text(records(hotel.offers)[0]?.seller) ?? hostOf(url) ?? "Parallel",
	};
}

function imageItem(image: Entry): LookupItem | undefined {
	const url = httpUrl(image.image_url);
	if (!url) return undefined;
	const page = httpUrl(image.source_page_url);
	const width = num(image.width);
	const height = num(image.height);
	return {
		title: text(image.title) ?? "Untitled image",
		url,
		page,
		description: width !== undefined && height !== undefined ? `${width}×${height}` : undefined,
		source: hostOf(page) ?? hostOf(url)!,
	};
}

function entityItem(entity: Entry): LookupItem | undefined {
	const title = text(entity.name);
	if (!title) return undefined;
	const url = httpUrl(entity.url);
	return { title, url, description: text(entity.description), source: hostOf(url) ?? "Parallel" };
}

export async function lookupParallel(query: LookupQuery, context: LookupContext): Promise<LookupResult> {
	const { path, body, list = "results", item } = planParallel(query);
	const payload = await context.withApiKey(apiKey =>
		fetchJson(
			"parallel",
			"Parallel",
			`${API_URL}${path}`,
			{
				method: "POST",
				headers: { Accept: "application/json", "Content-Type": "application/json", "x-api-key": apiKey },
				body: JSON.stringify(body),
				signal: context.signal,
			},
			apiKey,
		),
	);
	const reply = asRecord(payload) ?? {};
	const entries = reply[list];
	// Without its list the reply is not an empty answer but one this code cannot read.
	if (!Array.isArray(entries)) {
		throw new SearchProviderError("parallel", `Parallel's reply has no \`${list}\` list`, 502);
	}
	return {
		// The entity search may return more than asked for, see MIN_ENTITY_MATCHES.
		items: records(entries).flatMap(entry => item(entry) ?? []).slice(0, query.limit),
		warnings: records(reply.warnings).flatMap(warning => text(warning.message) ?? []),
		requestId: text(reply.search_id) ?? text(reply.entity_set_id),
	};
}
