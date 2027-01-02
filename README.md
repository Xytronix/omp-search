# omp-search

An [omp](https://github.com/can1357/oh-my-pi) extension that adds web search providers: company filings, world news, academic papers, SerpApi, developer documentation, and the search built into several model providers.

## What it adds

| Name | Searches | Needs |
|---|---|---|
| `sec` | Full text of SEC EDGAR filings since 2001 | nothing |
| `gdelt` | News from around the world, last three months | nothing |
| `context7` | Documentation and code examples for a library, from Context7 | a Context7 key |
| `papers` | Ranked academic results across selected indexes | see the index list below |
| Individual academic indexes | One index using the same query syntax and deduplication | that index's credentials only |
| `firecrawl-dev` | GitHub issues, merged pull requests, READMEs and curated docs | nothing; a Firecrawl key raises the limit |
| `serpapi`, `serpapi-scholar`, `serpapi-news`, `serpapi-patents`, `serpapi-forums` | Google, Scholar, News, Patents and forum results | a SerpApi key |
| `serpapi-transcript` | Timestamped transcript of a YouTube video (give its URL or id) | a SerpApi key |
| your own names | Custom search tools | a standard MCP server |
| `treg` and the `treg-…` names below | Web, news, papers, X and other sites, on Treg's daily free calls only | a Treg token |
| `treg-paid` and the `treg-paid-…` names | The same searches as paid Treg calls, up to a daily limit | a Treg token and `tregPaid.dailyUsd` |
| `combined` | Several of these at once, merged into one list | `combine.sources` |

It also lets these model providers search with their own models, on the key you already use for them: Mistral, Groq (GPT-OSS models), Moonshot, MiniMax (Token Plan), Venice and Qianfan. Some of them charge for each search.

A provider that needs a key does not search until you set one. If you name a provider and it fails, you see its error; the extension never sends your search to a different provider instead.

## Install

```sh
omp plugin marketplace add Xytronix/omp-search
omp plugin install omp-search@omp-search
```

Or from a local clone:

```sh
git clone https://github.com/Xytronix/omp-search
omp plugin install ./omp-search
```

Requires omp 19.9.0 or later. How you reach the providers depends on your omp, and the extension detects which applies:

| Your omp | Providers in the table above | Mistral, Groq, Moonshot, MiniMax, Venice, Qianfan |
|---|---|---|
| Official [omp](https://github.com/can1357/oh-my-pi) | the `omp_search` tool | `web_search` |
| A build with the `registerSearchProvider` extension API, such as [19.9.1-xy.1](https://github.com/Xytronix/oh-my-pi-upstream) | `web_search`, as `web/<name>` | `web_search` |

Both run the same searches with the same keys and settings.

## Use

### On official omp

The agent gets one more tool, `omp_search`, next to `web_search`. It picks a provider by name for each search, so you can just ask: "search `sec` for going concern lithium after:2026-01-01". The tool searches only the provider it names. If that provider needs a key you have not set, it says which one.

`web/<name>` models, `modelRoles.web: web/<name>` and `omp q --model web/<name>` do not exist for these providers here. Where this page says `web/<name>`, use `omp_search` with that name. `omp q` does not load extensions on official omp.

The model providers' own searches run in `web_search`. Name one of their models in `config.yml`:

```yaml
modelRoles:
  web: mistral/mistral-large-latest
```

If that model has no key or its search fails, official omp's `web_search` continues with its own list of providers. To use only the model you named, turn that list off:

```yaml
retry:
  fallbackChains:
    web: []
```

Official omp has no names for these providers. Notes it writes itself, such as "answered by … after …", can call them "OpenAI API". Errors from the search name the real provider, and the request goes to that provider.

### With the `registerSearchProvider` API

Nothing changes in your searches until you choose one of the new providers. In `config.yml`:

```yaml
modelRoles:
  web: web/papers
```

To use a model provider's own search, name one of its models, for example `web: mistral/mistral-large-latest`.

To let the model choose a provider for each search, turn on `providers.webSearchProviderChoice`. To try one directly:

```sh
omp q --model web/sec "going concern lithium after:2026-01-01"
```

### Queries

The usual search words work: `site:`, `-site:`, `after:`, `before:` and quoted phrases. `papers` also takes `doi:10.1145/3366423.3380306` for one paper, `cites:<id>` for papers that cite it and `refs:<id>` for the papers it cites. `sec` refuses search words that EDGAR would misread and says which ones it takes.

`context7` takes a library and then a question, as plain text:

```text
/vercel/next.js/v16.2.9 how do I cache a page
react how do I share state between components
```

Name the library by its Context7 ID (`/owner/repo`, with `/version` or `@version` for one version) or by its name. A name with spaces goes in quotes: `"Ruby on Rails" how do I add a migration`. Context7 picks the best match for a name, which takes a second request. The result says which library it is from, and when Context7 serves another version than the one you asked for.

## Keys and settings

Set keys as environment variables. With the `registerSearchProvider` API you can also store them with `/login <name>`; official omp has no login for these names.

| Variable | `/login` name | For |
|---|---|---|
| `SERPAPI_API_KEY` | `serpapi` | All `serpapi` providers and Google Scholar in `papers` |
| `FIRECRAWL_API_KEY` | `firecrawl` | `firecrawl-dev`, optional |
| `OPENALEX_API_KEY` | `openalex` | `papers`, optional |
| `SEMANTIC_SCHOLAR_API_KEY` | `semantic-scholar` | `papers`, optional |
| `CORE_API_KEY` | `core` | `papers`, optional |
| `CONTEXT7_API_KEY` | `context7` | `context7` |
| `NCBI_API_KEY` | `ncbi` | PubMed and PMC, optional |
| `OPENREVIEW_TOKEN` | `openreview` | Required bearer token. Renew expired tokens yourself. |
| `ZENODO_TOKEN` | `zenodo` | Optional bearer token |
| `OPENAIRE_TOKEN` | `openaire` | Optional short-lived token; anonymous limit 60 requests per hour |
| `BASE_API_KEY` | `base` | Approved non-commercial use only. Also set `BASE_NONCOMMERCIAL=1`. |
| `TREG_TOKEN` | `treg` | All `treg` and `treg-paid` providers. Use a team token or dashboard API key, which names its team. |

| Setting | Variable | Meaning |
|---|---|---|
| `papers.sources` | `PAPERS_SOURCES` | Comma-separated index IDs in priority order. Default: `openalex,semantic,europepmc,crossref,scholar,core`. |
| `papers.email` | `PAPERS_EMAIL` | Optional contact for the paper indexes and direct Unpaywall v2 enrichment. Leave empty to send no email. |
| | `SEC_EDGAR_USER_AGENT` | Your name and email address, which the SEC asks automated clients to send |

Change the two settings in `/settings` under this plugin, or keep them in `config.yml`. The plugin's setting wins over `config.yml`, which wins over the variable.

If `providers.webKeyless` is off, the providers that would run without a key of yours are skipped, or refused by `omp_search`. `providers.webSearchTimeoutSeconds` limits each search.

### Academic indexes

Each ID works as `web/<id>` and as a `papers.sources` entry. For example, `PAPERS_SOURCES=arxiv,dblp,openalex` selects three indexes for `web/papers`. An unavailable or incompatible index is skipped with a reason. Slow sources can miss the aggregate deadline; select one directly to wait for it.

| IDs | Coverage and access |
|---|---|
| `openalex`, `semantic`, `europepmc`, `crossref`, `scholar`, `core` | OpenAlex, Semantic Scholar, Europe PMC, Crossref, Google Scholar via SerpApi, and CORE. These are the defaults. |
| `arxiv`, `dblp`, `openreview` | arXiv Atom, dblp bibliography and public OpenReview submissions. arXiv requests are serialized and spaced by at least 3.1 seconds per process. Respect the [shared arXiv usage limits](https://info.arxiv.org/help/api/tou.html) across clients. |
| `pubmed`, `pmc` | NCBI E-utilities citation summaries. [NCBI disclaimer and copyright notice](https://www.ncbi.nlm.nih.gov/About/disclaimer.html). Provide an appropriate registered contact via `papers.email` when using NCBI. |
| `biorxiv`, `medrxiv` | Keyword discovery through Europe PMC, exact preprint DOI and version lookup through the repository API. Preprints may not have been peer reviewed. |
| `zenodo`, `openaire`, `doaj`, `hal` | Zenodo publications ([non-military use](https://about.zenodo.org/terms/)), [OpenAIRE Graph](https://graph.openaire.eu/docs/apis/terms) (CC BY, retain attribution), DOAJ articles and HAL metadata. |
| `ssrn`, `ieee`, `acm` | Crossref metadata scoped to SSRN, IEEE and ACM DOI prefixes. Not direct searches of the publisher websites; records without matching DOIs are missing. |
| `base` | [BASE HTTP interface](https://api.base-search.net/), only with an approved key and non-commercial use confirmation. |
| `citeseerx`, `iacr` | OpenAlex records with a CiteSeerX or IACR ePrint repository location. Partial coverage, especially CiteSeerX. Not full archive searches. |

Search returns metadata and links, not permission to redistribute a document. Check the licence of each work before downloading or reusing its contents.

Use `web/papers` for the combined ranking or choose a single index, for example `web/crossref` with `doi:10.1038/nature12373`. An explicit choice ignores `papers.sources` without changing it. `web/semantic` uses the `semantic-scholar` login. `web/scholar` uses the academic result format; `web/serpapi-scholar` uses the standalone SerpApi format. Citation queries (`cites:` and `refs:`) require an index supporting them, such as OpenAlex.

No email is needed for open-access links supplied by the indexes. OpenAlex includes [Unpaywall data](https://help.openalex.org/access/unpaywall/) with its results. With a contact email, missing links for works with DOIs are also checked via the [direct Unpaywall v2 API](https://unpaywall.org/api/v2), which requires an email. A landing page is labelled “Open access”, not “PDF”.

With a SerpApi key, `papers` can use paid Google Scholar searches by default. To avoid this, set `papers.sources` to `openalex,semantic,europepmc,crossref,core`. Selecting `web/serpapi-scholar` still searches Scholar directly.

### Treg's free calls

[Treg](https://treg.to) resells many search APIs and gives accounts a daily number of free calls. These providers use only those: `treg`, `treg-news`, `treg-publications`, `treg-google`, `treg-google-news`, `treg-scholar`, `treg-patents`, `treg-bing`, `treg-yahoo`, `treg-x`, `treg-reddit`, `treg-linkedin`, `treg-bluesky`, `treg-youtube`, `treg-tiktok`, `treg-hackernews` and `treg-github`.

The APIs behind them are paid ones; Treg or a sponsor covers the call. Every request names one fixed tool with Treg's `:free` variant, which Treg refuses rather than charges. Before a search, the extension checks Treg's public catalog that the tool is still free. When the free calls are used up, the search fails; it never continues on a paid call. Should Treg ever report a charge, all Treg searches stop until omp restarts. Treg sets the number of free calls and can change it.

### Treg's paid calls

Paid searches are off until you set a daily limit in your **user** `config.yml` and restart omp. A project's config cannot turn them on.

```yaml
tregPaid:
  dailyUsd: 0.50   # most to spend per UTC day, 0.001 to 100
  callUsd: 0.01    # most one search may cost, 0.0001 to 1; this is the default
```

Each free search then has a paid counterpart with a name of its own: `treg-paid` for `treg`, `treg-paid-x` for `treg-x`, and so on. The extension never turns a free search into a paid one: a paid provider runs only when it is named. With the `registerSearchProvider` API, naming it in `modelRoles.web` or `retry.fallbackChains.web` counts too, so leave it out of those unless you want paid searches there. omp does not ask before each paid search. Paid providers cannot be listed in `combine.sources`.

- **Cost:** each result shows what the search cost and how much is counted today. Treg can charge for a search that finds nothing.
- **Limits:** before a search is sent, its highest price is set aside from the daily limit, and Treg is told to refuse anything dearer. All omp sessions that share your omp folder share the limit. Other computers and other programs that use your Treg account do not count; set a spending limit at Treg for those.
- **Unknown cost:** after a timeout or a lost connection, the search may still have been charged, so its highest price stays counted. A paid search is not repeated.

Lowering a limit or removing `tregPaid` takes effect at the next search. The record is `omp-search-treg-spend.db` in your omp folder; it holds dates and amounts, not queries. Deleting it resets today's count.

### Combined search

List two to six providers in your **user** `config.yml`, then restart omp:

```yaml
combine:
  sources: [treg, treg-x, gdelt]
```

`combined` asks all of them, merges results with the same address and puts pages that several sources found first. It returns links and excerpts, not the sources' direct answers. A source without its key, or one that fails or is slow, is left out and named in the answer. Each search uses every listed source's quota. If `providers.webKeyless` is off, `combined` runs only when no listed source is keyless.

### Reranking

Optionally, a rerank model orders the merged results by meaning. It is off until you set it in your **user** `config.yml`:

```yaml
searchRerank:
  url: https://api.jina.ai/v1/rerank
  model: jina-reranker-v3
  headers:
    Authorization: "Bearer ${JINA_API_KEY}"
  send: titles
  native: false
```

The endpoint must take `{ model, query, documents }` and answer with `relevance_score` per `index`, as Cohere, Jina, Voyage and OpenRouter do. A server on your own machine works too, over `http`.

| Key | Default | Meaning |
|---|---|---|
| `send` | `titles` | `snippets` also sends the result excerpts |
| `native` | `false` | Also order omp's own `web_search` results. Needs an omp with the `registerSearchReranker` extension API; others ignore it. |
| `maxCandidates` | 30 | Most results sent, 2 to 100 |
| `maxChars` | 12000 | Most characters sent per request, 500 to 100000 |
| `maxPerDay` | 200 | Most requests per UTC day, counted separately by each running omp |
| `timeoutMs` | 3000 | Longest wait, 100 to 10000 |

If the endpoint fails or a limit is reached, the results keep their merged order. After a failure it is left alone for five minutes.

### Direct MCP servers

Add tools to `providers.mcpSearch` in your **user** `config.yml`, then restart omp. Each entry creates a provider with that name. Use a Streamable HTTP endpoint or a local stdio command, not both:

```yaml
providers:
  mcpSearch:
    team-docs:
      url: https://docs.example.org/mcp
      headers:
        Authorization: "Bearer ${DOCS_TOKEN}"
      tool: find
      args: { q: "{query}", count: "{limit}" }
      results: { path: items, title: title, url: link, snippet: text }
    local-index:
      command: [/opt/team/bin/search-server, --stdio]
      env: { INDEX_TOKEN: "${LOCAL_INDEX_TOKEN}" }
      tool: search
      args: { query: "{query}" }
      results: { path: hits }
```

Only configure servers and tools you trust. A command runs as your user, without a shell. Use absolute paths and keep secrets out of command arguments and URLs. The header and environment values above reference environment variables. Omit them for servers that need no credentials.

Use the final endpoint URL: redirects are refused. Headers require HTTPS except on loopback. Streamable HTTP supports JSON and event-stream replies, not the legacy HTTP+SSE transport or interactive OAuth login. A local command starts once per search in your home directory. A missing variable or executable makes the provider unavailable.

`{query}`, `{limit}` and `{recency}` are filled in for each search. `results` names the fields to read: `path` is the field that holds the list, and `date` and `answer` are optional. For a tool that answers with `key: value` text instead of JSON, set `format: records`. `maxResults` (1 to 50, default 10) caps the list. Entries in a project's config are ignored, so a repository cannot add one. Restart omp after a change.

### Structured lookup

The `omp_lookup` tool returns items with prices, ratings, addresses, times and links instead of web pages. It is off by default. Turn it on in your **user** `config.yml`, then restart omp:

```yaml
providers:
  structuredLookup: true
```

| Provider | Looks up | Needs |
|---|---|---|
| `parallel` | places, shopping, flights, hotels, images, companies, people | `PARALLEL_API_KEY` or `/login parallel` |
| `serpapi` | places, reviews, shopping (Google or an Amazon store), flights, hotels, images, jobs, events, news, trends | `SERPAPI_API_KEY`; one search per lookup |
| `osm` | places | a Nominatim server you name |

Each lookup names one provider and only that provider is asked. Arguments that a lookup cannot use are refused before anything is sent. SerpApi lists only the outbound flights of a round trip.

OpenStreetMap has no default server. Name one to use it:

```yaml
providers:
  structuredLookup:
    nominatimUrl: https://nominatim.example.org
    overpassUrl: https://overpass.example.org/api/interpreter
```

`overpassUrl` is optional. It is asked only when Nominatim finds nothing in a location, and the result says so. If you name the public `https://nominatim.openstreetmap.org`, its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) applies to you; the extension sends it at most one request per second. `osm` does not run while `providers.webKeyless` is off.

This setting is ignored in a project's config. If your omp has a `lookup` tool of its own, you may not need this one.

## Privacy

`papers` queries the selected indexes and, with `papers.email` set, looks up results at Unpaywall. `serpapi-transcript` also asks YouTube for the video title. Direct Forums searches requesting more than ten results can cost two SerpApi searches. Each custom MCP tool receives the arguments you map; its server controls where they go next. Keep credentials in the configured environment variables, not in query templates.

`omp_lookup` sends the arguments of a lookup, such as your travel dates or the description of a person, to the provider the call names. Reviews come without the reviewers' names. OpenStreetMap answers are kept in memory for up to an hour.

Treg passes your search to an upstream it chooses. `combined` sends it to every source you list. With `searchRerank` set, the rerank endpoint receives the search words without `site:` and similar filters, and result titles, plus excerpts if you allow them. It does not receive the results' addresses, and results on bare IP addresses or hosts with a private-looking name are left out. A private site under an ordinary domain name cannot be told apart, so leave `native` off if your searches return such pages.

## Development

```sh
bun install
bun x tsc --noEmit -p tsconfig.json
bun test
```

`bun test` runs offline with local fixtures and test keys, end to end on the installed official omp. Set `OMP_STOCK` to the `packages/coding-agent` folder of another official checkout to run on that one. To include the searches through the `registerSearchProvider` API, set `OMP_WITH_HOOK` to the same folder of a checkout that has it.

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.
