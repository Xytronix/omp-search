/**
 * The `omp_lookup` tool. Each call names its provider and only that provider is
 * asked: a missing key or a failure is reported, never answered by another.
 */
import type { ApiKey } from "@oh-my-pi/pi-ai/auth-retry";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { guardErrors } from "../guard";
import { withAuth } from "../host-root";
import { hostSetting } from "../stock";
import { LOOKUP_PROVIDERS } from "./providers";
import {
	LOOKUP_KINDS,
	LOOKUP_PROVIDER_IDS,
	type LookupConfig,
	type LookupItem,
	type LookupParams,
	type LookupProviderId,
	type LookupResult,
} from "./types";
import { validateLookup } from "./validate";

/** Not `lookup`: a build may have a tool of its own by that name. */
export const LOOKUP_TOOL = "omp_lookup";

/** Flight and hotel searches gather live prices, which takes longer than a web search. */
const TIMEOUT_MS = 90_000;

interface LookupToolDetails {
	provider: LookupProviderId;
	response?: LookupResult;
	error?: string;
}

interface LookupToolResult {
	content: { type: "text"; text: string }[];
	details: LookupToolDetails;
	isError?: boolean;
}

/** The provider's key: one omp holds, else the environment variable. */
function findKey(provider: LookupProviderId, ctx: ExtensionContext): ApiKey | undefined {
	const { credential } = LOOKUP_PROVIDERS[provider];
	if (!credential) return undefined;
	const { modelRegistry } = ctx;
	if (modelRegistry.authStorage.keys.source(credential.id) !== undefined) {
		return modelRegistry.resolver(credential.id, { sessionId: ctx.sessionManager.getSessionId() });
	}
	return process.env[credential.env]?.trim() || undefined;
}

/** Why the provider may not be asked now, or `undefined` when it may. */
function refusal(provider: LookupProviderId, key: ApiKey | undefined, config: LookupConfig): string | undefined {
	const { label, credential } = LOOKUP_PROVIDERS[provider];
	if (hostSetting("models.offline") === true) return `${label} is not available in offline mode.`;
	if (credential) return key ? undefined : `${label} needs an API key. Set ${credential.env} (${credential.url}).`;
	if (!config.nominatimUrl) {
		return `${label} needs a server. The user must set providers.structuredLookup.nominatimUrl in config.yml.`;
	}
	if (hostSetting("providers.webKeyless") === false) {
		return `${label} would search without a key of yours, and providers.webKeyless is off.`;
	}
	return undefined;
}

function renderItem(item: LookupItem, index: number): string {
	const { title, price, currency, rating, reviews, lat, lng } = item;
	const head = [
		title,
		price === undefined ? undefined : currency ? `${price} ${currency}` : `${price}`,
		rating === undefined ? undefined : `rated ${rating}`,
		reviews === undefined ? undefined : `${reviews} reviews`,
	];
	const lines = [
		item.url,
		item.page && `page: ${item.page}`,
		item.id && `id: ${item.id}`,
		[item.address, item.phone].filter(Boolean).join(" · "),
		lat !== undefined && lng !== undefined ? `${lat},${lng}` : undefined,
		item.times,
		item.description,
		`source: ${item.source}`,
	];
	return [`[${index + 1}] ${head.filter(Boolean).join(" · ")}`, ...lines.filter(Boolean).map(line => `    ${line}`)].join(
		"\n",
	);
}

function render(label: string, kind: string, { items, warnings = [] }: LookupResult): string {
	const count = items.length === 0 ? "no results" : `${items.length} result${items.length === 1 ? "" : "s"}`;
	return [`${label} · ${kind} · ${count}`, ...warnings.map(warning => `Note: ${warning}`), ...items.map(renderItem)].join(
		"\n",
	);
}

async function runLookup(
	params: LookupParams,
	config: LookupConfig,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
): Promise<LookupToolResult> {
	signal?.throwIfAborted();
	const { provider, kind } = params;
	const { label, run } = LOOKUP_PROVIDERS[provider];
	const failed = (error: string): LookupToolResult => ({
		content: [{ type: "text", text: `Error: ${error}` }],
		details: { provider, error },
		isError: true,
	});

	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	try {
		const { query, warnings } = validateLookup(params);
		const key = findKey(provider, ctx);
		const refused = refusal(provider, key, config);
		if (refused) return failed(refused);

		const result = await untilAborted(lookupSignal, () =>
			guardErrors(provider, label, guard =>
				run(query, {
					config,
					signal: lookupSignal,
					timeoutMs: TIMEOUT_MS,
					withApiKey: attempt =>
						withAuth(key, apiKey => attempt(guard.keep(apiKey)), {
							signal: lookupSignal,
							missingKeyMessage: `${label} has no API key.`,
						}),
				}),
			),
		);
		const response = { ...result, warnings: [...warnings, ...(result.warnings ?? [])] };
		return { content: [{ type: "text", text: render(label, kind, response) }], details: { provider, response } };
	} catch (error) {
		// A cancelled call ends as cancelled, never as a failed lookup.
		signal?.throwIfAborted();
		if (timeout.aborted) return failed(`${label} timed out after ${TIMEOUT_MS / 1_000}s.`);
		return failed(error instanceof Error ? error.message : String(error));
	}
}

const DESCRIPTION = [
	"Look up structured facts: places, reviews, products, flights, hotels, images, companies, people, jobs, events, news and search trends. Returns items with prices, ratings, addresses, times and links. For general questions use web_search.",
	"Only the named provider is asked; a failed lookup is reported, never sent to another one.",
	"Providers:",
	...LOOKUP_PROVIDER_IDS.map(id => `- ${id}: ${LOOKUP_PROVIDERS[id].kinds.join(", ")}`),
	"Kinds:",
	"- places: query, optional location (city, address or postal code)",
	"- reviews: query is the id a serpapi places result lists, place_id:<id>",
	"- shopping: query, optional location as a 2-letter country code; with serpapi, site:amazon.<tld> in the query searches that Amazon store",
	"- flights: origin, destination, depart, optional return and guests",
	"- hotels: location, checkin, checkout, optional guests",
	"- images, news: query, optional location as a 2-letter country code",
	"- companies, people: query describes whom to find by public, professional facts",
	"- jobs, events: query, optional location",
	"- trends: query is up to five comma-separated terms, optional location as a country or region code; newest first",
	"Leave out arguments a kind does not list. Prices are quotes at the time of the lookup.",
].join("\n");

export function registerLookupTool(pi: ExtensionAPI, config: LookupConfig): void {
	const { zod: z } = pi;
	pi.registerTool({
		name: LOOKUP_TOOL,
		label: "Structured Lookup",
		description: DESCRIPTION,
		parameters: z.object({
			provider: z.enum(LOOKUP_PROVIDER_IDS).describe("Provider to ask"),
			kind: z.enum(LOOKUP_KINDS).describe("What to look up"),
			query: z.string().describe("What to find").optional(),
			location: z.string().describe("Where, in the form the kind takes").optional(),
			origin: z.string().describe("Departure airports, comma-separated IATA codes").optional(),
			destination: z.string().describe("Arrival airports, comma-separated IATA codes").optional(),
			depart: z.string().describe("Outbound date, YYYY-MM-DD").optional(),
			return: z.string().describe("Return date, YYYY-MM-DD").optional(),
			checkin: z.string().describe("Check-in date, YYYY-MM-DD").optional(),
			checkout: z.string().describe("Check-out date, YYYY-MM-DD").optional(),
			guests: z.number().describe("Adults travelling or staying").optional(),
			limit: z.number().describe("Most results to return, 1 to 20; default 10").optional(),
		}),
		approval: "read",
		execute: (_toolCallId, params: LookupParams, signal, _onUpdate, ctx) => runLookup(params, config, signal, ctx),
	});
}
