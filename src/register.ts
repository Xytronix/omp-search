import { userConfigValue } from "./config";
import { resolveGatewayConfig } from "./gateway/client";
import { parseGatewaySearchEngines } from "./gateway/engines";
import { gatewayEngineSearch } from "./gateway/search";
import { type Guard, guardErrors } from "./guard";
import type { ModelSearchParams, SearchDefinition, SearchHost, SearchRequest } from "./hook";
import { firecrawlKeyIsSelfHosted, searchFirecrawlDeveloper } from "./providers/firecrawl-dev";
import { searchGdelt } from "./providers/gdelt";
import { searchGroq } from "./providers/groq";
import { searchMiniMax } from "./providers/minimax";
import { searchMistral } from "./providers/mistral";
import { searchMoonshot } from "./providers/moonshot";
import { papersIsKeyless, searchPapers } from "./providers/papers/index";
import { searchQianfan } from "./providers/qianfan";
import { searchSecEdgar } from "./providers/sec";
import { searchSerpApi } from "./providers/serpapi";
import {
	SERPAPI_VERTICAL_IDS,
	searchSerpApiGateway,
	searchSerpApiVertical,
	searchYouTubeTranscript,
} from "./providers/serpapi-gateway";
import { searchVenice } from "./providers/venice";
import { SEARCH_LABELS, type SearchResponse } from "./search/types";

type Engine = Omit<SearchDefinition, "label" | "search"> & {
	label?: string;
	search(request: SearchRequest, guard: Guard): Promise<SearchResponse>;
};

const gatewayConfigured = (): boolean => resolveGatewayConfig() !== null;

/** Keeps the gateway's address and key out of error messages. */
function keepGateway(guard: Guard): void {
	const gateway = resolveGatewayConfig();
	if (!gateway) return;
	guard.keep(gateway.endpoint);
	guard.keep(gateway.apiKey);
}

/** An engine on the user's own gateway: offered only while one is configured. */
function gatewayEngine(
	description: string | undefined,
	search: (request: SearchRequest) => Promise<SearchResponse>,
): Engine {
	return {
		description,
		keyless: false,
		isAvailable: gatewayConfigured,
		search: (request, guard) => {
			keepGateway(guard);
			return search(request);
		},
	};
}

const VERTICAL_DESCRIPTIONS: Record<(typeof SERPAPI_VERTICAL_IDS)[number], string> = {
	"serpapi-scholar": "Google Scholar papers and citations",
	"serpapi-news": "Google News articles",
	"serpapi-patents": "Google Patents",
	"serpapi-forums": "Google's forum results: Reddit, Stack Overflow-style threads, GitHub discussions",
};

const ENGINES: Readonly<Record<string, Engine>> = {
	sec: {
		description: "Full text of SEC EDGAR filings since 2001",
		keyless: true,
		search: request => searchSecEdgar(request),
	},
	gdelt: {
		description: "Worldwide news coverage of the last three months",
		keyless: true,
		search: request => searchGdelt(request),
	},
	papers: {
		description:
			"Scholarly papers merged from several indexes; doi:<doi>, cites:<id> and refs:<id> look up one work and its citations",
		credentials: [
			{ id: "openalex", env: "OPENALEX_API_KEY", url: "https://openalex.org/settings/api", optional: true },
			{
				id: "semantic-scholar",
				env: "SEMANTIC_SCHOLAR_API_KEY",
				url: "https://www.semanticscholar.org/product/api",
				optional: true,
			},
			{ id: "core", env: "CORE_API_KEY", url: "https://core.ac.uk/services/api", optional: true },
		],
		keyless: context => papersIsKeyless(context.settings, context.apiKeys),
		search: async (request, guard) => {
			keepGateway(guard);
			const response = await searchPapers(request, {
				settings: request.settings,
				apiKey: async id =>
					request.apiKeys.has(id) ? request.withApiKey(async key => guard.keep(key), id) : undefined,
			});
			// The answer lists each index's failure, whose text comes from outside.
			return { ...response, answer: response.answer && guard.clean(response.answer) };
		},
	},
	serpapi: {
		description: "Google results with answer box and related questions",
		credentials: {
			env: "SERPAPI_API_KEY",
			url: "https://serpapi.com/manage-api-key",
			optional: true,
		},
		keyless: false,
		isAvailable: context => context.hasApiKey || gatewayConfigured(),
		search: (request, guard) => {
			if (request.hasApiKey) return request.withApiKey(key => searchSerpApi(request, guard.keep(key)));
			keepGateway(guard);
			return searchSerpApiGateway(request);
		},
	},
	...Object.fromEntries(
		SERPAPI_VERTICAL_IDS.map(id => [
			id,
			gatewayEngine(VERTICAL_DESCRIPTIONS[id], request => searchSerpApiVertical(id, request)),
		]),
	),
	"serpapi-transcript": gatewayEngine(
		"Timestamped transcript of the YouTube video the query names (URL or video id)",
		searchYouTubeTranscript,
	),
	"firecrawl-dev": {
		description:
			"GitHub issues, merged pull requests, READMEs and curated docs, for error messages and library questions",
		credentials: {
			id: "firecrawl",
			env: "FIRECRAWL_API_KEY",
			url: "https://www.firecrawl.dev/app/api-keys",
			optional: true,
		},
		keyless: context => !context.hasApiKey || firecrawlKeyIsSelfHosted(),
		search: (request, guard) =>
			request.hasApiKey && !firecrawlKeyIsSelfHosted()
				? request.withApiKey(key => searchFirecrawlDeveloper(request, guard.keep(key)))
				: searchFirecrawlDeveloper(request),
	},
};

type ModelSearch = (params: ModelSearchParams, keep: Guard["keep"]) => Promise<SearchResponse>;

/** Own-model search by model provider; the label's key is the search's id in results. */
const MODEL_SEARCHES: readonly [provider: string, id: string, search: ModelSearch][] = [
	["mistral", "mistral", searchMistral],
	["groq", "groq", searchGroq],
	["moonshot", "moonshot", searchMoonshot],
	["minimax-code", "minimax", searchMiniMax],
	["minimax-code-cn", "minimax", searchMiniMax],
	["venice", "venice", searchVenice],
	["qianfan", "qianfan", searchQianfan],
];

function registerEngine(host: SearchHost, id: string, { search, ...definition }: Engine): void {
	const label = definition.label ?? SEARCH_LABELS[id] ?? id;
	host.registerSearchProvider(id, {
		...definition,
		label,
		search: async request => {
			const { provider: _provider, ...result } = await guardErrors(id, label, guard => search(request, guard));
			return result;
		},
	});
}

/** Registers every provider; one that omp refuses is reported and leaves the others in place. */
export function registerProviders(host: SearchHost): void {
	const attempt = (id: string, register: () => void): void => {
		try {
			register();
		} catch (error) {
			host.logger.error(
				`omp-search: ${id} is not registered: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	for (const [id, engine] of Object.entries(ENGINES)) attempt(id, () => registerEngine(host, id, engine));

	const { engines, problems } = parseGatewaySearchEngines(userConfigValue("providers.gatewaySearch"));
	for (const problem of problems) host.logger.error(`omp-search: ${problem}`);
	for (const engine of engines) {
		attempt(engine.id, () =>
			registerEngine(host, engine.id, {
				...gatewayEngine(engine.description, gatewayEngineSearch(engine)),
				label: engine.label,
			}),
		);
	}

	for (const [provider, id, search] of MODEL_SEARCHES) {
		attempt(provider, () =>
			host.registerProvider(provider, {
				rules: { "web-search": "extension" },
				webSearch: params => guardErrors(id, SEARCH_LABELS[id] ?? id, guard => search(params, guard.keep)),
			}),
		);
	}
}
