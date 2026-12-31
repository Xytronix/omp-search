# Changelog

## 0.2.0

- Select any of 23 academic indexes directly, or combine them with `papers.sources`. The default set is unchanged. Publisher and archive coverage through Crossref and OpenAlex is partial.
- Search with Context.dev and use a SerpApi key directly for Google, Scholar, News, Patents, Forums and YouTube transcripts.
- **Configuration change:** use `providers.mcpSearch` with a direct URL or stdio command for custom tools. Previous server-specific settings are not read. Configure the upstream credentials yourself.
- OpenAlex supplies open-access links without a contact address. Direct Unpaywall v2 enrichment still requires an email.

## 0.1.0

- Search SEC EDGAR, GDELT, academic papers, SerpApi, Firecrawl Developer Index and supported model providers.

Requires an omp build with the `registerSearchProvider` extension API, such as [19.9.1-xy.1](https://github.com/Xytronix/oh-my-pi-upstream) or a compatible later version.
