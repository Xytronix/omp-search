import { registerCombinedSearch } from "./combined";
import { searchContext7 } from "./providers/context7";
import { type Guard, guardErrors } from "./guard";
import type { ModelSearchParams, SearchDefinition, SearchHost, SearchRequest } from "./hook";
import { registerMcpSearch } from "./mcp";
import { firecrawlKeyIsSelfHosted, searchFirecrawlDeveloper } from "./providers/firecrawl-dev";
import { searchGdelt } from "./providers/gdelt";
import { searchGroq } from "./providers/groq";
import { searchMiniMax } from "./providers/minimax";
import { searchMistral } from "./providers/mistral";
import { searchMoonshot } from "./providers/moonshot";
import { papersIsKeyless, searchPapers, SOURCES } from "./providers/papers/index";
import { PAPER_SOURCE_IDS, type PaperSourceId } from "./providers/papers/types";
import { searchQianfan } from "./providers/qianfan";
import { searchSecEdgar } from "./providers/sec";
import { searchSerpApi } from "./providers/serpapi";
import { searchSerpApiDirect, SERPAPI_VERTICAL_IDS, type SerpApiDirectId } from "./providers/serpapi-direct";
import { searchTreg, TREG_SEARCH_IDS, TREG_SEARCHES, type TregSearchId } from "./providers/treg";
import {
	readTregPaidConfig,
	searchTregPaid,
	TREG_PAID_SEARCHES,
	type TregPaidId,
	tregPaidLabel,
} from "./providers/treg-paid";
import { searchVenice } from "./providers/venice";
import { registerReranker, type Reranker } from "./rerank";
import { SEARCH_LABELS, type SearchResponse } from "./search/types";

type Engine = Omit<SearchDefinition, "label" | "search"> & {
	label?: string;
	search(request: SearchRequest, guard: Guard): Promise<SearchResponse>;
};

export const serpApiCredential = {
	id: "serpapi",
	env: "SERPAPI_API_KEY",
	url: "https://serpapi.com/manage-api-key",
};

function serpApiEngine(id: "serpapi" | SerpApiDirectId, description: string): Engine {
	return {
		description,
		credentials: serpApiCredential,
		keyless: false,
		search: (request, guard) => request.withApiKey(key => id === "serpapi"
			? searchSerpApi(request, guard.keep(key))
			: searchSerpApiDirect(id, request, guard.keep(key))),
	};
}

const VERTICAL_DESCRIPTIONS: Record<(typeof SERPAPI_VERTICAL_IDS)[number], string> = {
	"serpapi-scholar": "Google Scholar papers and citations",
	"serpapi-news": "Google News articles",
	"serpapi-patents": "Google Patents",
	"serpapi-forums": "Google's forum results: Reddit, Stack Overflow-style threads, GitHub discussions",
};

const paperCredentials = [
	{ id: "openalex", env: "OPENALEX_API_KEY", url: "https://openalex.org/settings/api", optional: true },
	{ id: "semantic-scholar", env: "SEMANTIC_SCHOLAR_API_KEY", url: "https://www.semanticscholar.org/product/api", optional: true },
	{ id: "core", env: "CORE_API_KEY", url: "https://core.ac.uk/services/api", optional: true },
	{ ...serpApiCredential, optional: true },
	{ id: "openreview", env: "OPENREVIEW_TOKEN", optional: true },
	{ id: "ncbi", env: "NCBI_API_KEY", optional: true },
	{ id: "base", env: "BASE_API_KEY", optional: true },
	{ id: "zenodo", env: "ZENODO_TOKEN", optional: true },
	{ id: "openaire", env: "OPENAIRE_TOKEN", optional: true },
];

function paperEngine(id?: PaperSourceId): Engine {
	const source = id && SOURCES[id];
	return {
		label: source?.label,
		description: source ? `Academic papers from ${source.label}` :
			"Scholarly papers merged from several indexes; doi:<doi>, cites:<id> and refs:<id> look up one work and its citations",
		credentials: source ? paperCredentials.filter(key => key.id === source.keyProvider)
			.map(key => ({ ...key, optional: !source.requiresKey })) : paperCredentials,
		keyless: context => source
			? !source.requiresKey && (!source.keyProvider || !context.apiKeys.has(source.keyProvider))
			: papersIsKeyless(context.settings, context.apiKeys),
		isAvailable: () => id !== "base" || process.env.BASE_NONCOMMERCIAL === "1",
		search: async (request, guard) => {
			const response = await searchPapers(request, {
				settings: id ? { ...request.settings, "papers.sources": id } : request.settings,
				apiKeys: request.apiKeys,
				withApiKey: (keyId, run) => request.withApiKey(key => run(guard.keep(key)), keyId),
			});
			return { ...response, answer: response.answer && guard.clean(response.answer) };
		},
	};
}

/** One token serves every Treg search. */
const tregCredential = { id: "treg", env: "TREG_TOKEN", url: "https://treg.to" };

function tregEngine(id: TregSearchId): Engine {
	return {
		description: TREG_SEARCHES[id].description,
		credentials: tregCredential,
		keyless: false,
		search: (request, guard) => request.withApiKey(key => searchTreg(id, request, guard.keep(key))),
	};
}

function tregPaidEngine(provider: TregPaidId, id: TregSearchId): Engine {
	const description = TREG_SEARCHES[id].description.replace("Treg's daily free calls", "paid Treg calls");
	return {
		label: tregPaidLabel(id),
		description: `${description}. COSTS MONEY: only when ${id} cannot answer`,
		credentials: tregCredential,
		keyless: false,
		isAvailable: () => readTregPaidConfig() !== undefined,
		search: (request, guard) => request.withApiKey(key => searchTregPaid(provider, request, guard.keep(key))),
	};
}

const ENGINES: Readonly<Record<string, Engine>> = {
	context7: {
		description:
			"Library documentation and code examples from Context7; start the query with a library name or /owner/repo[/version] ID, then the question",
		credentials: { env: "CONTEXT7_API_KEY", url: "https://context7.com/dashboard" },
		keyless: false,
		search: (request, guard) => request.withApiKey(key => searchContext7(request, guard.keep(key))),
	},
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
	papers: paperEngine(),
	...Object.fromEntries(PAPER_SOURCE_IDS.map(id => [id, paperEngine(id)])),
	serpapi: serpApiEngine("serpapi", "Google results with answer box and related questions"),
	...Object.fromEntries(SERPAPI_VERTICAL_IDS.map(id => [id, serpApiEngine(id, VERTICAL_DESCRIPTIONS[id])])),
	"serpapi-transcript": serpApiEngine(
		"serpapi-transcript",
		"Timestamped transcript of the YouTube video the query names (URL or video id)",
	),
	...Object.fromEntries(TREG_SEARCH_IDS.map(id => [id, tregEngine(id)])),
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
	const engines = new Map<string, SearchDefinition>();
	const recorder: SearchHost = {
		registerSearchProvider: (id, definition) => {
			host.registerSearchProvider(id, definition);
			engines.set(id, definition);
		},
		registerProvider: (name, config) => host.registerProvider(name, config),
		logger: host.logger,
	};
	for (const [id, engine] of Object.entries(ENGINES)) attempt(id, () => registerEngine(recorder, id, engine));

	const problems: string[] = [];
	if (readTregPaidConfig(problems)) {
		for (const [provider, id] of TREG_PAID_SEARCHES) {
			// Not through `recorder`: `combined` would spend money without showing what each search cost.
			attempt(provider, () => registerEngine(host, provider, tregPaidEngine(provider, id)));
		}
	}
	for (const problem of problems) host.logger.error(`omp-search: ${problem}`);

	attempt("providers.mcpSearch", () => registerMcpSearch(recorder));

	let rerank: Reranker | undefined;
	attempt("searchRerank", () => {
		rerank = registerReranker(host);
	});
	attempt("combined", () => registerCombinedSearch(host, engines, rerank));

	for (const [provider, id, search] of MODEL_SEARCHES) {
		attempt(provider, () =>
			host.registerProvider(provider, {
				rules: { "web-search": "extension" },
				webSearch: params => guardErrors(id, SEARCH_LABELS[id] ?? id, guard => search(params, guard.keep)),
			}),
		);
	}
}
