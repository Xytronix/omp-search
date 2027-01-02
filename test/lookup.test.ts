/** `omp_lookup` in the installed omp's own extension loader and model registry, with made-up servers. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { lookup as hostSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import searchExtension from "../src/index";
import { readLookupConfig } from "../src/lookup/config";
import { clearOsmCacheForTests } from "../src/lookup/osm";
import type { LookupItem, LookupParams, LookupResult } from "../src/lookup/types";
import type { FetchImpl } from "../src/search/types";
import { answering, failure, hanging, isolate } from "./helpers";

const { writeConfig } = isolate();

const PARALLEL_KEY = "parallel-key-fake";
const SERPAPI_KEY = "serpapi-key-fake";
const KEY_VARIABLES = ["PARALLEL_API_KEY", "SERPAPI_API_KEY"];
const savedKeys = new Map(KEY_VARIABLES.map(name => [name, process.env[name]]));
const realFetch = globalThis.fetch;
const PAGE = "https://example.com/page";
const NOMINATIM = "https://nominatim.example";
const OVERPASS = "https://overpass.example/api/interpreter";

let settings: Settings;
let authStorage: AuthStorage;
let registry: ModelRegistry;

beforeAll(async () => {
	resetSettingsForTest();
	settings = await Settings.init({ inMemory: true, cwd: os.tmpdir() });
});
beforeEach(async () => {
	for (const name of KEY_VARIABLES) delete process.env[name];
	clearOsmCacheForTests();
	authStorage = await AuthStorage.create(":memory:");
	registry = new ModelRegistry(authStorage, undefined, { settings });
});
afterEach(() => {
	globalThis.fetch = realFetch;
	for (const id of ["providers.webKeyless", "models.offline"]) hostSetting(id)!.clearOverride(settings);
	registry.syncExtensionSources([]);
	registry.dispose();
	authStorage.close();
});
afterAll(() => {
	resetSettingsForTest();
	for (const [name, value] of savedKeys) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function serve<T extends FetchImpl>(fetch: T): T {
	globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
	return fetch;
}

const enhanced = (pi: ExtensionAPI) =>
	searchExtension(Object.assign(pi, { registerSearchProvider() {}, registerProvider() {} }));

async function tools(factory: (pi: ExtensionAPI) => Promise<void> = searchExtension) {
	return (await loadExtensionFromFactory(factory, os.tmpdir(), new EventBus(), new ExtensionRuntime())).tools;
}

interface Outcome {
	text: string;
	isError: boolean;
	items: LookupItem[];
	response?: LookupResult;
}

/** Runs a lookup on an enhanced omp, whose extension registers nothing else that matters here. */
async function lookup(params: LookupParams, signal?: AbortSignal): Promise<Outcome> {
	const { definition } = (await tools(enhanced)).get("omp_lookup")!;
	const context = { cwd: os.tmpdir(), modelRegistry: registry, sessionManager: { getSessionId: () => "session" } };
	const result = await definition.execute("call", params, signal, undefined, context as unknown as ExtensionContext);
	const { response } = result.details as { response?: LookupResult };
	return {
		text: result.content.map(block => (block.type === "text" ? block.text : "")).join("\n"),
		isError: result.isError === true,
		items: response?.items ?? [],
		response,
	};
}

function turnOn(keys = true): void {
	writeConfig("providers:\n  structuredLookup: true\n");
	if (!keys) return;
	authStorage.keys.setRuntime("parallel", PARALLEL_KEY);
	authStorage.keys.setRuntime("serpapi", SERPAPI_KEY);
}

function useOsm(servers: Record<string, string> = { nominatimUrl: NOMINATIM }): void {
	writeConfig(JSON.stringify({ providers: { structuredLookup: servers } }));
}

describe("registration", () => {
	it.each([
		["stock", searchExtension],
		["enhanced", enhanced],
	])("is off by default and registers once turned on: %s omp", async (_name, factory) => {
		expect((await tools(factory)).has("omp_lookup")).toBe(false);
		turnOn(false);
		expect((await tools(factory)).has("omp_lookup")).toBe(true);
	});

	it("stays off when set to false", async () => {
		writeConfig("providers:\n  structuredLookup: false\n");
		expect((await tools(enhanced)).has("omp_lookup")).toBe(false);
	});

	it("reports unusable settings and drops them", () => {
		useOsm({ nominatimUrl: "https://user:secret@osm.example", overpassUrl: "file:///etc/passwd", nominatim: "x" });
		const { config, problems } = readLookupConfig();
		expect(config).toEqual({});
		expect(problems).toHaveLength(3);
		expect(problems.join("\n")).not.toContain("secret");
		writeConfig("providers:\n  structuredLookup: everything\n");
		expect(readLookupConfig()).toEqual({ problems: ["providers.structuredLookup must be true or a mapping"] });
	});
});

describe("validation", () => {
	const flight = { provider: "serpapi", kind: "flights", origin: "FRA", destination: "JFK" } as const;
	const hotel = { provider: "parallel", kind: "hotels", location: "Lisbon", checkin: "2027-03-01" } as const;
	const cases: [string, LookupParams, string][] = [
		["a kind the provider lacks", { provider: "osm", kind: "jobs", query: "cook" }, "use provider serpapi"],
		["people at SerpApi", { provider: "serpapi", kind: "people", query: "chemists" }, "use provider parallel"],
		["a blank query", { provider: "serpapi", kind: "news", query: "  " }, "needs `query`"],
		["an argument of another kind", { ...hotel, checkout: "2027-03-02", origin: "FRA" }, "does not take `origin`"],
		["a missing date", flight, "needs `depart`"],
		["a day that does not exist", { ...flight, depart: "2027-02-30" }, "calendar date"],
		["a month that does not exist", { ...flight, depart: "2027-13-01" }, "calendar date"],
		["a return before departure", { ...flight, depart: "2027-02-10", return: "2027-02-09" }, "before `depart`"],
		["a city as airport", { ...flight, origin: "Frankfurt", depart: "2027-02-10" }, "IATA"],
		["a stay of no nights", { ...hotel, checkout: "2027-03-01" }, "after `checkin`"],
		["no guests", { ...hotel, checkout: "2027-03-02", guests: 0 }, "`guests`"],
		["a limit of zero", { provider: "serpapi", kind: "jobs", query: "cook", limit: 0 }, "`limit`"],
		["a broken limit", { provider: "serpapi", kind: "jobs", query: "cook", limit: 1.5 }, "`limit`"],
		["six trend terms", { provider: "serpapi", kind: "trends", query: "a,b,c,d,e,f" }, "1 to 5"],
		["a city for trends", { provider: "serpapi", kind: "trends", query: "a", location: "Berlin" }, "US-CA"],
		["a city for images", { provider: "parallel", kind: "images", query: "a", location: "Berlin" }, "2-letter"],
		["a city for Parallel shopping", { provider: "parallel", kind: "shopping", query: "a", location: "Berlin" }, "2-letter"],
		["a store at Parallel", { provider: "parallel", kind: "shopping", query: "a site:amazon.de" }, "provider serpapi"],
		["another shop's site", { provider: "serpapi", kind: "shopping", query: "a site:shop.example" }, "Amazon stores only"],
		["a store without a product", { provider: "serpapi", kind: "shopping", query: "site:amazon.de" }, "needs a product"],
		["a name instead of a place id", { provider: "serpapi", kind: "reviews", query: "Cafe Uno" }, "place_id:<id>"],
	];
	it.each(cases)("refuses %s and sends nothing", async (_name, params, reason) => {
		turnOn();
		const fetch = serve(answering(() => Response.json({})));
		const { text, isError } = await lookup(params);
		expect(text).toContain(reason);
		expect(isError).toBe(true);
		expect(fetch.calls).toEqual([]);
	});

	it("says when it reduces the limit", async () => {
		turnOn();
		const fetch = serve(answering(() => Response.json({ results: [] })));
		const { text } = await lookup({ provider: "parallel", kind: "places", query: "ramen", limit: 50 });
		expect(fetch.calls[0]!.body.advanced_settings.max_results).toBe(20);
		expect(text).toContain("at most 20");
	});
});

describe("access", () => {
	it("names the missing key and does not use another provider's", async () => {
		turnOn(false);
		process.env.SERPAPI_API_KEY = SERPAPI_KEY;
		const fetch = serve(answering(() => Response.json({})));
		const { text, isError } = await lookup({ provider: "parallel", kind: "places", query: "ramen" });
		expect(text).toContain("PARALLEL_API_KEY");
		expect(isError).toBe(true);
		expect(fetch.calls).toEqual([]);
	});

	it("reports a failure without the key and asks nobody else", async () => {
		turnOn();
		const fetch = serve(answering(() => Response.json({ error: { message: `refused ${PARALLEL_KEY}` } }, { status: 500 })));
		const { text, isError } = await lookup({ provider: "parallel", kind: "places", query: "ramen" });
		expect(text).toContain("Parallel error (500): refused");
		expect(text).not.toContain(PARALLEL_KEY);
		expect(isError).toBe(true);
		expect(new Set(fetch.calls.map(({ url }) => url.host))).toEqual(new Set(["api.parallel.ai"]));
	});

	it("reports a reply it cannot read instead of an empty answer", async () => {
		turnOn();
		serve(answering(() => Response.json({ rows: [] })));
		expect((await lookup({ provider: "parallel", kind: "places", query: "ramen" })).text).toContain("no `results` list");
	});

	it("sends nothing in offline mode", async () => {
		turnOn();
		hostSetting("models.offline")!.override(settings, true);
		const fetch = serve(answering(() => Response.json({})));
		expect((await lookup({ provider: "serpapi", kind: "news", query: "rates" })).text).toContain("offline mode");
		expect(fetch.calls).toEqual([]);
	});

	it("has no OpenStreetMap server of its own", async () => {
		turnOn();
		const fetch = serve(answering(() => Response.json([])));
		const { text } = await lookup({ provider: "osm", kind: "places", query: "cafe" });
		expect(text).toContain("providers.structuredLookup.nominatimUrl");
		expect(fetch.calls).toEqual([]);
	});

	it("does not ask OpenStreetMap with providers.webKeyless off", async () => {
		useOsm();
		hostSetting("providers.webKeyless")!.override(settings, false);
		const fetch = serve(answering(() => Response.json([])));
		expect((await lookup({ provider: "osm", kind: "places", query: "cafe" })).text).toContain("webKeyless is off");
		expect(fetch.calls).toEqual([]);
	});

	it("refuses redirects, which could carry the key elsewhere", async () => {
		turnOn();
		const redirects: (string | undefined)[] = [];
		serve(async (_input, init) => {
			redirects.push(init?.redirect);
			return Response.json({ results: [] });
		});
		await lookup({ provider: "parallel", kind: "places", query: "ramen" });
		expect(redirects).toEqual(["error"]);
	});

	it("ends a cancelled lookup as cancelled", async () => {
		turnOn();
		const stop = new AbortController();
		serve((input, init) => {
			queueMicrotask(() => stop.abort());
			return hanging(input, init);
		});
		const run = lookup({ provider: "parallel", kind: "places", query: "ramen" }, stop.signal);
		expect((await failure(run)).name).toBe("AbortError");
	});
});

describe("Parallel", () => {
	it("returns places with contact details and opening hours", async () => {
		turnOn();
		const place = {
			name: "Hako Ramen",
			url: "https://www.hako.example",
			address: "Main St 1",
			phone: "+49 30 1",
			latitude: 52.4,
			longitude: 13.3,
			rating: "great",
			opening_hours: { monday: [{ opens: "11:30", closes: "22:00" }], tuesday: [] },
			open_now: false,
		};
		const fetch = serve(answering(() => Response.json({ search_id: "s1", results: [place, { url: PAGE }, null] })));
		const { items, response, text } = await lookup({ provider: "parallel", kind: "places", query: "ramen", location: "Berlin" });
		expect(fetch.calls[0]!.headers.get("x-api-key")).toBe(PARALLEL_KEY);
		expect(fetch.calls[0]!.body).toEqual({ query: "ramen", location: "Berlin", advanced_settings: { max_results: 10 } });
		expect(response?.requestId).toBe("s1");
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			title: "Hako Ramen",
			rating: "great",
			lat: 52.4,
			times: "closed now; Mon 11:30-22:00; Tue closed",
			source: "hako.example",
		});
		expect(text).toContain("Main St 1 · +49 30 1");
	});

	it("returns both legs of a round trip", async () => {
		turnOn();
		const leg = (from: string, to: string, flight: string) => ({
			departure_airport: from,
			departure_time: "11:35",
			arrival_airport: to,
			arrival_time: "14:20",
			duration_minutes: 225,
			stops: 0,
			segments: [{ airline: "Found Air", flight_number: flight }],
		});
		const itinerary = { url: PAGE, price: 116, outbound: leg("BER", "LIS", "FA 1"), inbound: leg("LIS", "BER", "FA 2") };
		const fetch = serve(answering(() => Response.json({ results: [itinerary] })));
		const { items } = await lookup({
			provider: "parallel",
			kind: "flights",
			origin: "ber, ham",
			destination: "LIS",
			depart: "2027-01-20",
			return: "2027-01-27",
			guests: 2,
		});
		expect(fetch.calls[0]!.body).toMatchObject({ origins: ["BER", "HAM"], return_date: "2027-01-27", adults: 2 });
		expect(items[0]).toMatchObject({
			title: "BER → LIS / LIS → BER · FA 1, FA 2",
			price: 116,
			currency: "USD",
			times: "out 11:35 → 14:20, 3h 45m, nonstop; back 11:35 → 14:20, 3h 45m, nonstop",
			source: "Found Air",
		});
	});

	it("keeps an image's page and drops an unsafe link", async () => {
		turnOn();
		const results = [
			{ title: "Gate", image_url: "https://cdn.example/gate.jpg", source_page_url: PAGE, width: 4, height: 3 },
			{ title: "Script", image_url: "javascript:alert(1)" },
		];
		serve(answering(() => Response.json({ results })));
		const { items } = await lookup({ provider: "parallel", kind: "images", query: "gate" });
		expect(items).toEqual([
			{ title: "Gate", url: "https://cdn.example/gate.jpg", page: PAGE, description: "4×3", source: "example.com" },
		]);
	});

	it.each(["companies", "people"] as const)("asks for the smallest number of %s allowed and trims it", async kind => {
		turnOn();
		const entities = ["A", "B", "C", "D", "E"].map(name => ({ name, url: `https://example.com/${name}` }));
		const fetch = serve(answering(() => Response.json({ entities })));
		const { items } = await lookup({ provider: "parallel", kind, query: "makers of kilns", limit: 2 });
		expect(fetch.calls[0]!.body).toEqual({ entity_type: kind, objective: "makers of kilns", match_limit: 5 });
		expect(items.map(({ title }) => title)).toEqual(["A", "B"]);
	});
});

describe("SerpApi", () => {
	/** Answers every request with `reply` and returns the lookup with the parameters sent. */
	async function google(params: Omit<LookupParams, "provider">, reply: object) {
		turnOn();
		const fetch = serve(answering(() => Response.json(reply)));
		const outcome = await lookup({ provider: "serpapi", ...params });
		expect(fetch.calls).toHaveLength(1);
		return { ...outcome, sent: fetch.calls[0]!.url.searchParams };
	}

	it("gives places the id a reviews lookup takes", async () => {
		const { items, sent } = await google(
			{ kind: "places", query: "cafe", location: "Berlin" },
			{ local_results: [{ title: "Cafe Uno", place_id: "ChIJ1", rating: 4.5 }], search_metadata: { id: "m1" } },
		);
		expect([sent.get("engine"), sent.get("q")]).toEqual(["google_maps", "cafe Berlin"]);
		expect(items[0]!.id).toBe("place_id:ChIJ1");

		const reviews = await google(
			{ kind: "reviews", query: items[0]!.id },
			{ place_info: { title: "Cafe Uno" }, reviews: [{ rating: 4, snippet: "Good", user: { name: "Private Person" } }] },
		);
		expect([reviews.sent.get("engine"), reviews.sent.get("place_id")]).toEqual(["google_maps_reviews", "ChIJ1"]);
		expect(reviews.items[0]).toMatchObject({ rating: 4, description: "Good", source: "Google Maps reviews of Cafe Uno" });
		expect(reviews.sent.get("json_restrictor")).not.toContain("user");
		expect(JSON.stringify(reviews.response)).not.toContain("Private Person");
	});

	it("does not guess the currency of a shared sign", async () => {
		const product = (price: string) => ({ title: price, product_link: PAGE, price, extracted_price: 9 });
		const { items } = await google(
			{ kind: "shopping", query: "kettle", location: "CA" },
			{ shopping_results: [product("$9.00"), product("€9.00"), product("CHF 9.00")] },
		);
		expect(items.map(({ currency }) => currency)).toEqual([undefined, "EUR", "CHF"]);
		expect(items[0]!.description).toBe("$9.00");
	});

	it("searches the Amazon store the query names", async () => {
		const { items, sent } = await google(
			{ kind: "shopping", query: "usb hub site:www.amazon.de" },
			{ organic_results: [{ title: "Hub", asin: "B0X", extracted_price: 29.99 }, { title: "No link" }] },
		);
		expect([sent.get("engine"), sent.get("k"), sent.get("amazon_domain")]).toEqual(["amazon", "usb hub", "amazon.de"]);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ url: "https://www.amazon.de/dp/B0X", price: 29.99, currency: "EUR" });
	});

	it("says that a round trip lists outbound flights only", async () => {
		const flight = {
			flights: [
				{
					airline: "Found Air",
					flight_number: "FA 4",
					departure_airport: { id: "FRA", time: "10:00" },
					arrival_airport: { id: "JFK", time: "12:45" },
				},
			],
			total_duration: 525,
			price: 812,
		};
		const { items, text, sent } = await google(
			{ kind: "flights", origin: "FRA", destination: "JFK", depart: "2027-02-10", return: "2027-02-17" },
			{ best_flights: [flight], search_metadata: { id: "m1", google_flights_url: PAGE } },
		);
		expect([sent.get("type"), sent.get("return_date")]).toEqual(["1", "2027-02-17"]);
		expect(sent.get("json_restrictor")!.match(/search_metadata/g)).toHaveLength(1);
		expect(text).toContain("Note: these are the outbound flights on 2027-02-10");
		expect(items[0]).toMatchObject({ title: "FRA → JFK · FA 4", url: PAGE, price: 812, times: "10:00 → 12:45, 8h 45m, nonstop" });
	});

	it("prices hotels per night", async () => {
		const { items } = await google(
			{ kind: "hotels", location: "Lisbon", checkin: "2027-03-01", checkout: "2027-03-03" },
			{ properties: [{ name: "Alfama", link: PAGE, rate_per_night: { extracted_lowest: 80 }, total_rate: { lowest: "$160" } }] },
		);
		expect(items[0]).toMatchObject({ price: 80, currency: "USD", description: "price per night · total $160" });
	});

	it("returns jobs with the first usable link to apply", async () => {
		const job = { title: "Welder", company_name: "Acme", apply_options: [{ link: "mailto:x" }, { link: PAGE }] };
		const { items } = await google({ kind: "jobs", query: "welder" }, { jobs_results: [job] });
		expect(items[0]).toMatchObject({ title: "Welder at Acme", url: PAGE, source: "Acme" });
	});

	it("returns events that have no page of their own", async () => {
		const event = { title: "Jam", date: { when: "Fri, 8 PM" }, address: ["Club", "Hamburg"], ticket_info: [{ link: PAGE }] };
		const { items, sent } = await google(
			{ kind: "events", query: "jazz", location: "Hamburg" },
			{ events_results: [event, { title: "Bare" }] },
		);
		expect(sent.get("q")).toBe("jazz in Hamburg");
		expect(items[0]).toMatchObject({ url: PAGE, address: "Club, Hamburg", times: "Fri, 8 PM" });
		expect(items[1]).toMatchObject({ title: "Bare", source: "Google Events" });
	});

	it("lists every news story once, group leads first", async () => {
		const story = (name: string) => ({ title: name, link: `https://example.com/${name}` });
		const { items, sent } = await google(
			{ kind: "news", query: "rates", location: "DE" },
			{ news_results: [{ title: "Group", highlight: story("a"), stories: [story("a"), story("b")] }, story("c")] },
		);
		expect(sent.get("gl")).toBe("de");
		expect(items.map(({ title }) => title)).toEqual(["a", "c", "b"]);
	});

	it("returns trends newest first", async () => {
		const point = (date: string, value: number) => ({ date, values: [{ query: "bun", extracted_value: value }] });
		const { items, sent } = await google(
			{ kind: "trends", query: "bun, ", location: "us-ca", limit: 1 },
			{ interest_over_time: { timeline_data: [point("Nov", 0), point("Dec", 74)] } },
		);
		expect([sent.get("q"), sent.get("geo")]).toEqual(["bun", "US-CA"]);
		expect(items.map(({ title, times }) => [title, times])).toEqual([["bun: 74", "Dec"]]);
	});

	it("reports no results as an empty answer", async () => {
		const reply = { error: "Google hasn't returned any results for this query." };
		const { text, isError } = await google({ kind: "jobs", query: "welder" }, reply);
		expect(text).toContain("no results");
		expect(isError).toBe(false);
	});
});

describe("OpenStreetMap", () => {
	const city = { name: "Mitte", boundingbox: ["52.49", "52.56", "13.30", "13.42"] };
	const cafe = {
		osm_type: "node",
		osm_id: 7,
		lat: "52.5",
		lon: "13.4",
		category: "amenity",
		type: "cafe",
		name: "Cafe Uno",
		display_name: "Cafe Uno, Mitte",
		extratags: { "contact:phone": "+49 30 2" },
	};
	const element = { type: "way", id: 42, center: { lat: 52.5, lon: 13.4 }, tags: { amenity: "fast_food" } };

	/** Answers the geocoding of a location, the place search and Overpass; returns the requests' hosts and Overpass queries. */
	function osm(replies: { area?: unknown[]; places?: unknown[]; overpass?: object }) {
		const hosts: string[] = [];
		const scripts: string[] = [];
		serve(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			hosts.push(url.host);
			if (url.href === OVERPASS) {
				scripts.push(new URLSearchParams(String(init?.body)).get("data")!);
				return Response.json(replies.overpass ?? { elements: [] });
			}
			return Response.json(url.searchParams.get("limit") === "1" ? (replies.area ?? []) : (replies.places ?? []));
		});
		return { hosts, scripts };
	}
	const params = { provider: "osm", kind: "places", query: "cafe", location: "Mitte" } as const;

	it("searches inside the location and answers a repeat from memory", async () => {
		useOsm();
		const { hosts } = osm({ area: [city], places: [cafe] });
		const { items } = await lookup(params);
		expect(items[0]).toMatchObject({
			title: "Cafe Uno",
			url: "https://www.openstreetmap.org/node/7",
			description: "cafe (amenity)",
			lat: 52.5,
			lng: 13.4,
			phone: "+49 30 2",
			source: "© OpenStreetMap contributors",
		});
		await lookup(params);
		expect(hosts).toEqual(["nominatim.example", "nominatim.example"]);
	});

	it("asks no Overpass server unless the user named one", async () => {
		useOsm();
		const { hosts } = osm({ area: [city] });
		expect((await lookup(params)).text).toContain("no results");
		expect(new Set(hosts)).toEqual(new Set(["nominatim.example"]));
	});

	it("says when the user's Overpass server answered, and escapes the query", async () => {
		useOsm({ nominatimUrl: NOMINATIM, overpassUrl: OVERPASS });
		const { scripts } = osm({ area: [city], overpass: { elements: [element] } });
		const { items, text } = await lookup({ ...params, query: 'fast "food' });
		expect(scripts).toHaveLength(1);
		expect(scripts[0]).toContain('"fast[ _-]\\"food",i](52.49,13.3,52.56,13.42)');
		expect(items[0]).toMatchObject({ title: "fast food (amenity)", lat: 52.5 });
		expect(text).toContain("Note: Nominatim had no match");
	});

	it("runs no tag search over a whole country", async () => {
		useOsm({ nominatimUrl: NOMINATIM, overpassUrl: OVERPASS });
		const { scripts } = osm({ area: [{ boundingbox: ["47.2", "55.0", "5.8", "15.0"] }] });
		expect((await lookup({ ...params, location: "Germany" })).text).toContain("too large");
		expect(scripts).toEqual([]);
	});

	it("reports an Overpass timeout, which arrives with status 200", async () => {
		useOsm({ nominatimUrl: NOMINATIM, overpassUrl: OVERPASS });
		osm({ area: [city], overpass: { elements: [], remark: "runtime error: Query timed out" } });
		const { text, isError } = await lookup(params);
		expect(text).toContain("Overpass error: runtime error");
		expect(isError).toBe(true);
	});

	it("reports a location it cannot find", async () => {
		useOsm();
		osm({});
		const { text, isError } = await lookup({ ...params, location: "Atlantis" });
		expect(text).toContain('no location "Atlantis"');
		expect(isError).toBe(true);
	});
});
