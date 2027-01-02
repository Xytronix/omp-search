/**
 * SerpApi's Google vertical engines and its Amazon engine, one request per
 * lookup. The `json_restrictor` keeps the reply to the fields read here.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { requestSerpApi, type SerpApiQuery, type SerpApiRequest, serpApiRecords } from "../providers/serpapi";
import { NEWS_FIELDS, newsEntries } from "../providers/serpapi-direct";
import { SearchProviderError } from "../search/types";
import { httpUrl } from "../search/values";
import type {
	FlightQuery,
	HotelQuery,
	LookupContext,
	LookupItem,
	LookupQuery,
	LookupResult,
	TextQuery,
} from "./types";
import { COUNTRY, duration, join, num, text } from "./values";

type Entry = Record<string, unknown>;

interface Plan {
	engine: SerpApiRequest["engine"];
	query: SerpApiQuery;
	/** Fields to keep in the reply besides the search id and the error. */
	fields: string;
	items(data: Entry): (LookupItem | undefined)[];
	warnings?: string[];
}

function refuse(message: string): never {
	throw new SearchProviderError("serpapi", message, 400);
}

const CURRENCY_SIGNS: Readonly<Record<string, string>> = { "€": "EUR", "£": "GBP", "₹": "INR", "₩": "KRW" };

/**
 * Amount and currency of a price. Signs several currencies share (`$`, `¥`,
 * `kr`) name none, so `label` then carries the price as Google shows it.
 */
function priced(amount: unknown, shown: unknown): { price?: number; currency?: string; label?: string } {
	const price = num(amount);
	const label = text(shown, 40);
	if (price === undefined || !label) return { price, label };
	const sign = Object.keys(CURRENCY_SIGNS).find(candidate => label.includes(candidate));
	const currency = /\b[A-Z]{3}\b/.exec(label)?.[0] ?? (sign && CURRENCY_SIGNS[sign]);
	return currency ? { price, currency } : { price, label };
}

// Places and reviews

const placeUrl = (placeId: string) =>
	`https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(placeId)}`;

function placeItem(entry: Entry): LookupItem | undefined {
	const title = text(entry.title);
	if (!title) return undefined;
	const placeId = text(entry.place_id);
	const gps = asRecord(entry.gps_coordinates);
	const type = Array.isArray(entry.type) ? entry.type[0] : entry.type;
	return {
		title,
		url: httpUrl(entry.website) ?? (placeId && placeUrl(placeId)),
		id: placeId && `place_id:${placeId}`,
		description: join([text(type), text(entry.price)]),
		rating: num(entry.rating),
		reviews: num(entry.reviews),
		address: text(entry.address),
		lat: num(gps?.latitude),
		lng: num(gps?.longitude),
		phone: text(entry.phone),
		times: text(entry.hours) ?? text(entry.open_state),
		source: "Google Maps",
	};
}

const PLACE_FIELDS =
	"{title,place_id,gps_coordinates,rating,reviews,address,phone,website,price,type,hours,open_state}";

function planPlaces({ query, location }: TextQuery): Plan {
	return {
		engine: "google_maps",
		query: { type: "search", q: join([query, location], " ") },
		fields: `local_results[].${PLACE_FIELDS},place_results.${PLACE_FIELDS}`,
		// A query that names one place is answered with that place alone.
		items: data => [...serpApiRecords(data.local_results), ...serpApiRecords([data.place_results])].map(placeItem),
	};
}

const PLACE_ID = /^(place_id|data_id):(\S+)$/;

/** Reviews carry no reviewer names: who wrote one is not part of the answer. */
function planReviews({ query }: TextQuery): Plan {
	const [, idKind, id] = PLACE_ID.exec(query) ?? [];
	if (!idKind || !id) refuse("A reviews lookup needs `query` as the id a places result lists, place_id:<id>.");
	return {
		engine: "google_maps_reviews",
		query: { [idKind]: id },
		fields: "place_info.{title,address},reviews[].{link,rating,date,iso_date,snippet,extracted_snippet}",
		items: data => {
			const place = asRecord(data.place_info);
			const name = text(place?.title);
			return serpApiRecords(data.reviews).map(review => {
				const rating = num(review.rating);
				return {
					title: rating === undefined ? "Review" : `Review, ${rating}/5`,
					url: httpUrl(review.link) ?? (idKind === "place_id" ? placeUrl(id) : undefined),
					description: text(asRecord(review.extracted_snippet)?.original) ?? text(review.snippet),
					rating,
					address: text(place?.address),
					times: text(review.iso_date) ?? text(review.date),
					source: name ? `Google Maps reviews of ${name}` : "Google Maps reviews",
				};
			});
		},
	};
}

// Shopping

const AMAZON_CURRENCIES: Readonly<Record<string, string>> = {
	"amazon.com": "USD",
	"amazon.ca": "CAD",
	"amazon.com.mx": "MXN",
	"amazon.com.br": "BRL",
	"amazon.co.uk": "GBP",
	"amazon.de": "EUR",
	"amazon.fr": "EUR",
	"amazon.it": "EUR",
	"amazon.es": "EUR",
	"amazon.nl": "EUR",
	"amazon.com.be": "EUR",
	"amazon.ie": "EUR",
	"amazon.co.jp": "JPY",
	"amazon.cn": "CNY",
	"amazon.in": "INR",
	"amazon.com.au": "AUD",
	"amazon.sg": "SGD",
	"amazon.ae": "AED",
	"amazon.sa": "SAR",
	"amazon.se": "SEK",
	"amazon.pl": "PLN",
	"amazon.com.tr": "TRY",
	"amazon.eg": "EGP",
};
const SITE = /(?:^|\s)site:(\S+)/i;

function planAmazon(domain: string, keywords: string): Plan {
	const currency = AMAZON_CURRENCIES[domain];
	return {
		engine: "amazon",
		query: { k: keywords, amazon_domain: domain },
		fields: "organic_results[].{title,link,extracted_price,rating,reviews,asin,delivery}",
		items: data =>
			serpApiRecords(data.organic_results).map(entry => {
				const title = text(entry.title);
				const asin = text(entry.asin);
				const url = httpUrl(entry.link) ?? (asin && `https://www.${domain}/dp/${encodeURIComponent(asin)}`);
				if (!title || !url) return undefined;
				const price = num(entry.extracted_price);
				return {
					title,
					url,
					description: text(Array.isArray(entry.delivery) ? entry.delivery.join("; ") : entry.delivery),
					price,
					currency: price === undefined ? undefined : currency,
					rating: num(entry.rating),
					reviews: num(entry.reviews),
					source: "Amazon",
				};
			}),
	};
}

function planShopping({ query, location }: TextQuery): Plan {
	const site = SITE.exec(query);
	if (site) {
		const domain = site[1].toLowerCase().replace(/^www\./, "");
		const keywords = query.replace(SITE, " ").replace(/\s+/g, " ").trim();
		if (!Object.hasOwn(AMAZON_CURRENCIES, domain)) {
			refuse(`A shopping lookup takes \`site:\` for Amazon stores only, such as site:amazon.de, not "${site[1]}".`);
		}
		if (!keywords) refuse("An Amazon lookup needs a product besides `site:`.");
		if (location) refuse("An Amazon lookup takes no `location`; the store in `site:` sets the country.");
		return planAmazon(domain, keywords);
	}
	const country = location !== undefined && COUNTRY.test(location);
	return {
		engine: "google_shopping",
		query: { q: query, gl: country ? location.toLowerCase() : undefined, location: country ? undefined : location },
		fields: "shopping_results[].{title,product_link,link,price,extracted_price,rating,reviews,source,delivery}",
		items: data =>
			serpApiRecords(data.shopping_results).map(entry => {
				const title = text(entry.title);
				const url = httpUrl(entry.product_link) ?? httpUrl(entry.link);
				if (!title || !url) return undefined;
				const { price, currency, label } = priced(entry.extracted_price, entry.price);
				return {
					title,
					url,
					description: join([label, text(entry.delivery)]),
					price,
					currency,
					rating: num(entry.rating),
					reviews: num(entry.reviews),
					source: text(entry.source) ?? "Google Shopping",
				};
			}),
	};
}

// Travel

function flightItem(entry: Entry, url: string): LookupItem | undefined {
	const legs = serpApiRecords(entry.flights);
	if (legs.length === 0) return undefined;
	const departure = asRecord(legs[0].departure_airport);
	const arrival = asRecord(legs[legs.length - 1].arrival_airport);
	const airlines = join([...new Set(legs.map(leg => text(leg.airline)))], ", ");
	const stops = legs.length - 1;
	const via = join(serpApiRecords(entry.layovers).map(layover => text(layover.id)), ", ");
	const price = num(entry.price);
	return {
		title: join([
			`${text(departure?.id) ?? "?"} → ${text(arrival?.id) ?? "?"}`,
			join(legs.map(leg => text(leg.flight_number)), ", "),
		])!,
		url,
		description: join([text(entry.type), via && `via ${via}`]),
		price,
		currency: price === undefined ? undefined : "USD",
		times: join(
			[
				`${text(departure?.time) ?? "?"} → ${text(arrival?.time) ?? "?"}`,
				duration(entry.total_duration),
				stops === 0 ? "nonstop" : `${stops} stop${stops === 1 ? "" : "s"}`,
			],
			", ",
		),
		source: airlines ?? "Google Flights",
	};
}

function planFlights(query: FlightQuery): Plan {
	const { origin, destination, depart, guests } = query;
	const back = query.return;
	const FLIGHT = "{flights,layovers,total_duration,price,type}";
	const search = `flights from ${origin} to ${destination} on ${depart}${back ? ` returning ${back}` : ""}`;
	return {
		engine: "google_flights",
		query: {
			departure_id: origin,
			arrival_id: destination,
			outbound_date: depart,
			return_date: back,
			type: back ? 1 : 2,
			adults: guests,
			currency: "USD",
		},
		fields: `best_flights[].${FLIGHT},other_flights[].${FLIGHT}`,
		// Google lists the return flights only after an outbound one is chosen, which takes another request.
		warnings: back
			? [
					`these are the outbound flights on ${depart}, priced for the whole round trip; open the link for return flights on ${back}, or use provider parallel for complete itineraries`,
				]
			: undefined,
		items: data => {
			const url =
				httpUrl(asRecord(data.search_metadata)?.google_flights_url) ??
				`https://www.google.com/travel/flights?${new URLSearchParams({ q: search })}`;
			const flights = [...serpApiRecords(data.best_flights), ...serpApiRecords(data.other_flights)];
			return flights.map(entry => flightItem(entry, url));
		},
	};
}

function planHotels({ location, checkin, checkout, guests }: HotelQuery): Plan {
	return {
		engine: "google_hotels",
		query: { q: location, check_in_date: checkin, check_out_date: checkout, adults: guests, currency: "USD" },
		fields:
			"properties[].{name,link,rate_per_night,total_rate,overall_rating,reviews,gps_coordinates,hotel_class,type}",
		items: data =>
			serpApiRecords(data.properties).map(entry => {
				const title = text(entry.name);
				if (!title) return undefined;
				const gps = asRecord(entry.gps_coordinates);
				const price = num(asRecord(entry.rate_per_night)?.extracted_lowest);
				const total = text(asRecord(entry.total_rate)?.lowest, 40);
				return {
					title,
					url:
						httpUrl(entry.link) ??
						`https://www.google.com/travel/search?${new URLSearchParams({ q: `${title} ${location}` })}`,
					description: join([
						text(entry.hotel_class) ?? text(entry.type),
						price === undefined ? undefined : "price per night",
						total && `total ${total}`,
					]),
					price,
					currency: price === undefined ? undefined : "USD",
					rating: num(entry.overall_rating),
					reviews: num(entry.reviews),
					lat: num(gps?.latitude),
					lng: num(gps?.longitude),
					times: `${checkin} → ${checkout}`,
					source: "Google Hotels",
				};
			}),
	};
}

// Images, jobs, events, news and trends

function planImages({ query, location }: TextQuery): Plan {
	return {
		engine: "google_images",
		query: { q: query, gl: location?.toLowerCase() },
		fields: "images_results[].{title,link,original,original_width,original_height,source}",
		items: data =>
			serpApiRecords(data.images_results).map(entry => {
				const url = httpUrl(entry.original);
				if (!url) return undefined;
				const width = num(entry.original_width);
				const height = num(entry.original_height);
				return {
					title: text(entry.title) ?? "Untitled image",
					url,
					page: httpUrl(entry.link),
					description: width !== undefined && height !== undefined ? `${width}×${height}` : undefined,
					source: text(entry.source) ?? "Google Images",
				};
			}),
	};
}

function planJobs({ query, location }: TextQuery): Plan {
	return {
		engine: "google_jobs",
		query: { q: query, location },
		fields: "jobs_results[].{title,company_name,location,via,share_link,apply_options,detected_extensions}",
		items: data =>
			serpApiRecords(data.jobs_results).map(entry => {
				const title = text(entry.title);
				if (!title) return undefined;
				const company = text(entry.company_name);
				const extensions = asRecord(entry.detected_extensions);
				const apply = serpApiRecords(entry.apply_options).map(option => httpUrl(option.link));
				return {
					title: company ? `${title} at ${company}` : title,
					url: apply.find(Boolean) ?? httpUrl(entry.share_link),
					description: join([text(extensions?.schedule_type), text(extensions?.salary), text(entry.via)]),
					address: text(entry.location),
					times: text(extensions?.posted_at),
					source: company ?? "Google Jobs",
				};
			}),
	};
}

function planEvents({ query, location }: TextQuery): Plan {
	return {
		engine: "google_events",
		query: { q: location ? `${query} in ${location}` : query },
		fields: "events_results[].{title,date,address,link,ticket_info,venue,description}",
		items: data =>
			serpApiRecords(data.events_results).map(entry => {
				const title = text(entry.title);
				if (!title) return undefined;
				const date = asRecord(entry.date);
				const venue = asRecord(entry.venue);
				const tickets = serpApiRecords(entry.ticket_info).map(ticket => httpUrl(ticket.link));
				return {
					title,
					// Many events have no page of their own, only a ticket seller or a venue.
					url: httpUrl(entry.link) ?? tickets.find(Boolean) ?? httpUrl(venue?.link),
					description: text(entry.description),
					address: Array.isArray(entry.address) ? join(entry.address.map(line => text(line)), ", ") : undefined,
					times: text(date?.when) ?? text(date?.start_date),
					source: text(venue?.name) ?? "Google Events",
				};
			}),
	};
}

function planNews({ query, location }: TextQuery): Plan {
	return {
		engine: "google_news",
		query: { q: query, gl: location?.toLowerCase() },
		fields: `news_results[].{${NEWS_FIELDS},highlight.{${NEWS_FIELDS}},stories[].{${NEWS_FIELDS}}}`,
		items: data => {
			const seen = new Set<string>();
			return newsEntries(data).map(entry => {
				const title = text(entry.title);
				const url = httpUrl(entry.link);
				if (!title || !url || seen.has(url)) return undefined;
				seen.add(url);
				return {
					title,
					url,
					description: text(entry.snippet),
					times: text(entry.iso_date) ?? text(entry.date),
					source: text(asRecord(entry.source)?.name) ?? "Google News",
				};
			});
		},
	};
}

function planTrends({ query, location }: TextQuery): Plan {
	const geo = location?.toUpperCase();
	const url = `https://trends.google.com/trends/explore?${new URLSearchParams({ q: query, ...(geo && { geo }) })}`;
	return {
		engine: "google_trends",
		query: { q: query, geo, data_type: "TIMESERIES" },
		fields: "interest_over_time.timeline_data[].{date,values}",
		items: data =>
			// Newest first, so that the limit keeps the recent points.
			serpApiRecords(asRecord(data.interest_over_time)?.timeline_data)
				.reverse()
				.map(point => {
					const date = text(point.date);
					const values = serpApiRecords(point.values).map(
						value => `${text(value.query) ?? query}: ${num(value.extracted_value) ?? text(value.value) ?? "?"}`,
					);
					if (!date || values.length === 0) return undefined;
					return { title: values.join(", "), url, times: date, source: "Google Trends" };
				}),
	};
}

function planSerpApi(query: LookupQuery): Plan {
	switch (query.kind) {
		case "flights":
			return planFlights(query);
		case "hotels":
			return planHotels(query);
		case "places":
			return planPlaces(query);
		case "reviews":
			return planReviews(query);
		case "shopping":
			return planShopping(query);
		case "images":
			return planImages(query);
		case "jobs":
			return planJobs(query);
		case "events":
			return planEvents(query);
		case "news":
			return planNews(query);
		case "trends":
			return planTrends(query);
		default:
			return refuse(`SerpApi does not serve ${query.kind}.`);
	}
}

export async function lookupSerpApi(query: LookupQuery, context: LookupContext): Promise<LookupResult> {
	const plan = planSerpApi(query);
	const { signal, timeoutMs } = context;
	const metadata = query.kind === "flights" ? "id,google_flights_url" : "id";
	const data = await context.withApiKey(apiKey =>
		requestSerpApi(apiKey, {
			engine: plan.engine,
			query: plan.query,
			jsonRestrictor: `${plan.fields},search_metadata.{${metadata}},error`,
			signal,
			timeoutMs,
		}),
	);
	return {
		items: plan.items(data).flatMap(item => item ?? []).slice(0, query.limit),
		warnings: plan.warnings,
		requestId: text(asRecord(data.search_metadata)?.id),
	};
}
