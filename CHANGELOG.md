# Changelog

## 0.4.0

- Search with paid Treg calls through `treg-paid` and the `treg-paid-…` providers. They are off until you set `tregPaid.dailyUsd` in your user `config.yml`. Each result shows its cost, and all omp sessions on the computer share the daily limit. The free `treg` providers still never make paid calls.
- **Configuration change:** `treg-paid` and the `treg-paid-…` names are now taken. Rename an entry of `providers.mcpSearch` that uses one.

## 0.3.0

- Works on official omp 19.9.0 and later. There, the `omp_search` tool reaches every standalone provider, including your MCP servers, and `web_search` runs the model providers' own searches. An omp with the `registerSearchProvider` extension API keeps the `web/<name>` providers.
- Look up library documentation and code examples with `context7`. Start the query with a library name or a Context7 ID such as `/vercel/next.js/v16.2.9`, then ask the question. It needs a `CONTEXT7_API_KEY`.
- Look up places, reviews, products, flights, hotels, images, companies, people, jobs, events, news and search trends with the new `omp_lookup` tool. It is off until you set `providers.structuredLookup` in your `config.yml`, and uses your Parallel key, your SerpApi key or an OpenStreetMap server you name.
- Search the web, news, papers, X, Reddit, LinkedIn, GitHub and more with `treg` and the `treg-…` providers. They use `TREG_TOKEN` and request only catalogued `:free` IDs, without falling back to paid Treg endpoints.
- Search several providers at once with `combined`: list them in `combine.sources`.
- Order combined results by meaning with a rerank endpoint of your choice (`searchRerank`, off by default), with limits on what is sent and how often.
- **Configuration change:** `combined`, `treg` and the `treg-…` names are now taken. Rename an entry of `providers.mcpSearch` that uses one.
- **Configuration change:** the `context` provider (Context.dev web search) is removed, and `CONTEXT_DEV_API_KEY` is no longer read. Choose another provider where your configuration names `web/context`.

## 0.2.0

- Select any of 23 academic indexes directly, or combine them with `papers.sources`. The default set is unchanged. Publisher and archive coverage through Crossref and OpenAlex is partial.
- Search with Context.dev and use a SerpApi key directly for Google, Scholar, News, Patents, Forums and YouTube transcripts.
- **Configuration change:** use `providers.mcpSearch` with a direct URL or stdio command for custom tools. Previous server-specific settings are not read. Configure the upstream credentials yourself.
- OpenAlex supplies open-access links without a contact address. Direct Unpaywall v2 enrichment still requires an email.

## 0.1.0

- Search SEC EDGAR, GDELT, academic papers, SerpApi, Firecrawl Developer Index and supported model providers.

Requires an omp build with the `registerSearchProvider` extension API, such as [19.9.1-xy.1](https://github.com/Xytronix/oh-my-pi-upstream) or a compatible later version.
