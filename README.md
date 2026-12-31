# omp-search

An [omp](https://github.com/can1357/oh-my-pi) extension that adds web search providers: company filings, world news, academic papers, SerpApi, developer documentation, and the search built into several model providers.

## What it adds

| Name | Searches | Needs |
|---|---|---|
| `sec` | Full text of SEC EDGAR filings since 2001 | nothing |
| `gdelt` | News from around the world, last three months | nothing |
| `context` | Context.dev web search | keyless for basic queries, optional key for additional features |
| `papers` | Ranked academic results across selected indexes | see the index list below |
| Individual academic indexes | One index using the same query syntax and deduplication | that index's credentials only |
| `firecrawl-dev` | GitHub issues, merged pull requests, READMEs and curated docs | nothing; a Firecrawl key raises the limit |
| `serpapi`, `serpapi-scholar`, `serpapi-news`, `serpapi-patents`, `serpapi-forums` | Google, Scholar, News, Patents and forum results | a SerpApi key |
| `serpapi-transcript` | Timestamped transcript of a YouTube video (give its URL or id) | a SerpApi key |
| your own names | Custom search tools | a standard MCP server |

It also lets these model providers search with their own models, on the key you already use for them: Mistral, Groq (GPT-OSS models), Moonshot, MiniMax (Token Plan), Venice and Qianfan. Some of them charge for each search.

A provider that needs a key is not offered until you set one. If you name a provider and it fails, you see its error; the extension never sends your search to a different provider instead.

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

Requires an omp build with the `registerSearchProvider` extension API, such as [19.9.1-xy.1](https://github.com/Xytronix/oh-my-pi-upstream) or a compatible later version. Run `omp --version` to check your build. If the API is missing, the extension reports it once and registers no providers.

## Use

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

The usual search words work: `site:`, `-site:`, `after:`, `before:` and quoted phrases. `papers` also takes `doi:10.1145/3366423.3380306` for one paper, `cites:<id>` for papers that cite it and `refs:<id>` for the papers it cites. `sec` refuses search words that EDGAR would misread and says which ones it takes.

## Keys and settings

Set keys as environment variables, or store them with `/login <name>`.

| Variable | `/login` name | For |
|---|---|---|
| `SERPAPI_API_KEY` | `serpapi` | All `serpapi` providers and Google Scholar in `papers` |
| `FIRECRAWL_API_KEY` | `firecrawl` | `firecrawl-dev`, optional |
| `OPENALEX_API_KEY` | `openalex` | `papers`, optional |
| `SEMANTIC_SCHOLAR_API_KEY` | `semantic-scholar` | `papers`, optional |
| `CORE_API_KEY` | `core` | `papers`, optional |
| `CONTEXT_DEV_API_KEY` | `context` | Basic web searches allow up to ten results without a key. Larger keyed searches can cost extra credits. |
| `NCBI_API_KEY` | `ncbi` | PubMed and PMC, optional |
| `OPENREVIEW_TOKEN` | `openreview` | Required bearer token. Renew expired tokens yourself. |
| `ZENODO_TOKEN` | `zenodo` | Optional bearer token |
| `OPENAIRE_TOKEN` | `openaire` | Optional short-lived token; anonymous limit 60 requests per hour |
| `BASE_API_KEY` | `base` | Approved non-commercial use only. Also set `BASE_NONCOMMERCIAL=1`. |

| Setting | Variable | Meaning |
|---|---|---|
| `papers.sources` | `PAPERS_SOURCES` | Comma-separated index IDs in priority order. Default: `openalex,semantic,europepmc,crossref,scholar,core`. |
| `papers.email` | `PAPERS_EMAIL` | Optional contact for the paper indexes and direct Unpaywall v2 enrichment. Leave empty to send no email. |
| | `SEC_EDGAR_USER_AGENT` | Your name and email address, which the SEC asks automated clients to send |

Change the two settings in `/settings` under this plugin, or keep them in `config.yml`. The plugin's setting wins over `config.yml`, which wins over the variable.

If `providers.webKeyless` is off, omp skips the providers that would run without a key of yours.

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

### Direct MCP servers

Add tools to `providers.mcpSearch` in your **user** `config.yml`, then restart omp. Each entry creates a `web/<name>` provider. Use a Streamable HTTP endpoint or a local stdio command, not both:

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

## Privacy

`papers` queries the selected indexes and, with `papers.email` set, looks up results at Unpaywall. `serpapi-transcript` also asks YouTube for the video title. Direct Forums searches requesting more than ten results can cost two SerpApi searches. Each custom MCP tool receives the arguments you map; its server controls where they go next. Keep credentials in the configured environment variables, not in query templates.

## Development

```sh
bun install
bun x tsc --noEmit -p tsconfig.json
bun test
```

`bun test` runs offline with local fixtures and test keys. To include end-to-end searches, set `OMP_WITH_HOOK` to the `packages/coding-agent` folder of an omp checkout that lets extensions add search providers.

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.
