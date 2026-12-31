# omp-search

An [omp](https://github.com/can1357/oh-my-pi) extension that adds web search providers: company filings, world news, academic papers, SerpApi, developer documentation, and the search built into several model providers.

## What it adds

| Name | Searches | Needs |
|---|---|---|
| `sec` | Full text of SEC EDGAR filings since 2001 | nothing |
| `gdelt` | News from around the world, last three months | nothing |
| `papers` | Academic papers from OpenAlex, Semantic Scholar, Europe PMC, Crossref, CORE and Google Scholar, merged into one list | nothing; optional keys below. Google Scholar needs your own gateway and is skipped without it |
| `firecrawl-dev` | GitHub issues, merged pull requests, READMEs and curated docs | nothing; a Firecrawl key raises the limit |
| `serpapi` | Google results | a SerpApi key, or your own gateway |
| `serpapi-scholar`, `serpapi-news`, `serpapi-patents`, `serpapi-forums` | Google Scholar, News, Patents and forum results | your own gateway |
| `serpapi-transcript` | Transcript of a YouTube video (give its address or id) | your own gateway |
| your own names | Any search tool on your own gateway | your own gateway |

It also lets these model providers search with their own models, on the key you already use for them: Mistral, Groq (GPT-OSS models), Moonshot, MiniMax (Token Plan), Venice and Qianfan. Some of them charge for each search.

"Your own gateway" is a [Bifrost](https://github.com/maximhq/bifrost) MCP gateway that you run and configure yourself. Without one, everything that needs it stays hidden.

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
| `SERPAPI_API_KEY` | `serpapi` | `serpapi` |
| `FIRECRAWL_API_KEY` | `firecrawl` | `firecrawl-dev`, optional |
| `OPENALEX_API_KEY` | `openalex` | `papers`, optional |
| `SEMANTIC_SCHOLAR_API_KEY` | `semantic-scholar` | `papers`, optional |
| `CORE_API_KEY` | `core` | `papers`, optional |

| Setting | Variable | Meaning |
|---|---|---|
| `papers.sources` | `PAPERS_SOURCES` | Which indexes to ask, separated by commas: `openalex`, `semantic`, `europepmc`, `crossref`, `scholar`, `core`. Default: all |
| `papers.email` | `PAPERS_EMAIL` | Your email address, sent to OpenAlex, Semantic Scholar, Crossref and CORE when they are asked. It also turns on Unpaywall, which finds free copies of papers and gets the address too. Default: none is sent |
| | `SEC_EDGAR_USER_AGENT` | Your name and email address, which the SEC asks automated clients to send |

Change the two settings in `/settings` under this plugin, or keep them in `config.yml`. The plugin's setting wins over `config.yml`, which wins over the variable.

If `providers.webKeyless` is off, omp skips the providers that would run without a key of yours.

### Your own gateway

Set both `BIFROST_MCP_ENDPOINT` and `BIFROST_MCP_API_KEY`, or add the gateway to omp's user `mcp.json` as the server `bifrost` with an `Authorization: Bearer` header. The `serpapi` names expect a server called `SerpAPI` on it.

Any other search tool on the gateway becomes a provider through your own `config.yml`:

```yaml
providers:
  gatewaySearch:
    team-docs:
      label: Team Docs
      server: Docs
      tool: find
      args:
        q: "{query}"
        count: "{limit}"
      results:
        path: items
        title: title
        url: url
        snippet: text
```

`{query}`, `{limit}` and `{recency}` are filled in for each search. `results` names the fields to read: `path` is the field that holds the list, and `date` and `answer` are optional. For a tool that answers with `key: value` text instead of JSON, set `format: records`. `maxResults` (1 to 50, default 10) caps the list. Entries in a project's config are ignored, so a repository cannot add one. Restart omp after a change.

## Privacy

Your search goes only to the provider you chose. `papers` asks every index in `papers.sources`, and with `papers.email` set it also looks up the found papers at Unpaywall. `serpapi-transcript` also asks YouTube for the title of the video. The extension writes no searches, keys or addresses to omp's log, and removes keys and addresses from error messages.

## Development

```sh
bun install
bun x tsc --noEmit -p tsconfig.json
bun test
```

The tests use made-up answers and keys and contact no service. The end-to-end searches run only when `OMP_WITH_HOOK` names the `packages/coding-agent` folder of an omp checkout that lets extensions add search providers.

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.
