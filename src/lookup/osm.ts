/**
 * OpenStreetMap places from the Nominatim server the user configured. When it
 * has no match and the user also configured an Overpass server, that one is
 * asked for the words in names and category tags; no other server ever is.
 *
 * The public Nominatim instance allows one request per second and wants repeated
 * queries answered from a cache:
 * https://operations.osmfoundation.org/policies/nominatim/
 */
import { asRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import { waitForPaperSlot as waitForSlot } from "../providers/papers/http";
import { serpApiRecords as records } from "../providers/serpapi";
import { SearchProviderError } from "../search/types";
import type { LookupContext, LookupItem, LookupQuery, LookupResult } from "./types";
import { fetchJson, join, num, text } from "./values";

const PUBLIC_NOMINATIM_HOST = "nominatim.openstreetmap.org";
/** One request per second, with a margin for clock skew. */
const PUBLIC_INTERVAL_MS = 1_100;
const CACHE_TTL_MS = 60 * 60 * 1_000;
const MAX_CACHE_ENTRIES = 64;
/** A tag search over a larger box (a state, a country) is too heavy for a shared server. */
const MAX_TAG_SEARCH_DEGREES = 1;
/** An address has a box of a few metres; a search around it covers at least this (1 to 2 km). */
const MIN_BOX_DEGREES = 0.02;
const BROWSE_URL = "https://www.openstreetmap.org";
const SOURCE = "© OpenStreetMap contributors";
const TAG_KEYS = "^(name|brand|amenity|shop|cuisine|tourism|leisure|craft|office|healthcare)$";
const CATEGORY_KEYS = ["amenity", "shop", "tourism", "leisure", "craft", "office", "healthcare"];

type Entry = Record<string, unknown>;

interface Box {
	south: number;
	north: number;
	west: number;
	east: number;
}

const cache = new Map<string, { expires: number; places: Entry[] }>();

export function clearOsmCacheForTests(): void {
	cache.clear();
}

async function searchNominatim(context: LookupContext, params: Record<string, string>): Promise<Entry[]> {
	const base = context.config.nominatimUrl!;
	const url = `${base}/search?${new URLSearchParams({ format: "jsonv2", ...params })}`;
	const hit = cache.get(url);
	if (hit && hit.expires > Date.now()) return hit.places;

	const { signal } = context;
	if (new URL(base).hostname === PUBLIC_NOMINATIM_HOST) await waitForSlot("nominatim", PUBLIC_INTERVAL_MS, signal);
	const reply = await fetchJson("osm", "Nominatim", url, {
		headers: { Accept: "application/json", "User-Agent": USER_AGENT },
		signal,
	});
	if (!Array.isArray(reply)) {
		const reason = text(asRecord(reply)?.error) ?? "the reply is not a list of places";
		throw new SearchProviderError("osm", `Nominatim error: ${reason}`, 502);
	}
	const places = records(reply);
	cache.delete(url);
	cache.set(url, { expires: Date.now() + CACHE_TTL_MS, places });
	// Maps iterate in insertion order, so the first key is the oldest.
	if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
	return places;
}

function widen(low: number, high: number): [number, number] {
	if (high - low >= MIN_BOX_DEGREES) return [low, high];
	const centre = (low + high) / 2;
	return [centre - MIN_BOX_DEGREES / 2, centre + MIN_BOX_DEGREES / 2];
}

/** Nominatim's `[south, north, west, east]`, widened for a location the size of a building. */
function boxOf(place: Entry | undefined): Box | undefined {
	const box = Array.isArray(place?.boundingbox) ? place.boundingbox.map(Number) : [];
	if (box.length !== 4 || !box.every(Number.isFinite)) return undefined;
	const [south, north] = widen(box[0], box[1]);
	const [west, east] = widen(box[2], box[3]);
	return { south, north, west, east };
}

async function searchTags(context: LookupContext, query: string, box: Box, limit: number): Promise<Entry[]> {
	// Escaped twice: each word for the regular expression, then the whole for the quoted string that holds it.
	const pattern = query
		.split(/\s+/)
		.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("[ _-]")
		.replace(/[\\"]/g, "\\$&");
	const area = `${box.south},${box.west},${box.north},${box.east}`;
	const reply = await fetchJson("osm", "Overpass", context.config.overpassUrl!, {
		method: "POST",
		headers: { Accept: "application/json", "User-Agent": USER_AGENT },
		body: new URLSearchParams({
			data: `[out:json][timeout:25];nwr[~"${TAG_KEYS}"~"${pattern}",i](${area});out center tags ${limit};`,
		}),
		signal: context.signal,
	});
	const { elements, remark } = asRecord(reply) ?? {};
	// Overpass reports its timeouts and memory limits beside partial results, with status 200.
	const problem = text(remark);
	if (problem?.startsWith("runtime error")) throw new SearchProviderError("osm", `Overpass error: ${problem}`, 502);
	if (!Array.isArray(elements)) throw new SearchProviderError("osm", "Overpass's reply has no `elements` list", 502);
	return records(elements);
}

/** `fast food (amenity)` for `amenity=fast_food`. */
function category(key: unknown, value: unknown): string | undefined {
	const name = text(value)?.replaceAll("_", " ");
	return name && name !== "yes" ? `${name} (${text(key) ?? "place"})` : text(key);
}

const contact = (tags: Entry | null, key: string): string | undefined =>
	text(tags?.[key]) ?? text(tags?.[`contact:${key}`]);

function coordinate(value: unknown): number | undefined {
	return num(typeof value === "string" ? Number.parseFloat(value) : value);
}

function nominatimItem(place: Entry): LookupItem | undefined {
	const tags = asRecord(place.extratags);
	const address = text(place.display_name);
	const title = text(place.name) ?? address?.split(",")[0];
	if (!title) return undefined;
	const lat = coordinate(place.lat);
	const lng = coordinate(place.lon);
	const type = text(place.osm_type);
	const id = num(place.osm_id);
	const point = lat !== undefined && lng !== undefined ? `?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}` : undefined;
	// Postcodes are results without an OpenStreetMap object of their own.
	const path = type && id !== undefined ? `${type}/${id}` : point;
	return {
		title,
		url: path && `${BROWSE_URL}/${path}`,
		description: join([category(place.category, place.type), contact(tags, "website")]),
		address,
		lat,
		lng,
		phone: contact(tags, "phone"),
		times: text(tags?.opening_hours),
		source: SOURCE,
	};
}

function overpassItem(element: Entry): LookupItem | undefined {
	const type = text(element.type);
	const id = num(element.id);
	const tags = asRecord(element.tags);
	if (!type || id === undefined || !tags) return undefined;
	const key = CATEGORY_KEYS.find(candidate => tags[candidate]);
	const kind = key && category(key, tags[key]);
	const centre = asRecord(element.center);
	const street = join([text(tags["addr:street"]) ?? text(tags["addr:place"]), text(tags["addr:housenumber"])], " ");
	const city = join([text(tags["addr:postcode"]), text(tags["addr:city"])], " ");
	return {
		title: text(tags.name) ?? text(tags.brand) ?? kind ?? `${type} ${id}`,
		url: `${BROWSE_URL}/${type}/${id}`,
		description: join([kind, text(tags.cuisine)?.replaceAll(";", ", ").replaceAll("_", " "), contact(tags, "website")]),
		address: join([street, city], ", "),
		lat: num(element.lat) ?? num(centre?.lat),
		lng: num(element.lon) ?? num(centre?.lon),
		phone: contact(tags, "phone"),
		times: text(tags.opening_hours),
		source: SOURCE,
	};
}

export async function lookupOsm(lookup: LookupQuery, context: LookupContext): Promise<LookupResult> {
	if (lookup.kind !== "places") {
		throw new SearchProviderError("osm", `OpenStreetMap does not serve ${lookup.kind}.`, 400);
	}
	const { query, location, limit } = lookup;
	const details = { limit: String(limit), extratags: "1" };
	const items = (places: Entry[]) => places.flatMap(place => nominatimItem(place) ?? []);
	if (!location) return { items: items(await searchNominatim(context, { q: query, ...details })) };

	const [area] = await searchNominatim(context, { q: location, limit: "1" });
	const box = boxOf(area);
	if (!box) throw new SearchProviderError("osm", `OpenStreetMap has no location "${location}".`, 404);
	const viewbox = `${box.west},${box.north},${box.east},${box.south}`;
	const found = items(await searchNominatim(context, { q: query, ...details, viewbox, bounded: "1" }));
	if (found.length > 0 || !context.config.overpassUrl) return { items: found };

	if (box.north - box.south > MAX_TAG_SEARCH_DEGREES || box.east - box.west > MAX_TAG_SEARCH_DEGREES) {
		return { items: [], warnings: [`"${location}" is too large for a tag search; name a city or district`] };
	}
	const elements = await searchTags(context, query, box, limit);
	return {
		items: elements.flatMap(element => overpassItem(element) ?? []),
		warnings: ["Nominatim had no match, so your Overpass server was searched by name and category"],
	};
}
