/**
 * Search providers on the user's own MCP servers (`providers.mcpSearch`),
 * reached over streamable HTTP or stdio.
 */
import { userConfigValue } from "../config";
import { guardErrors } from "../guard";
import type { SearchHost } from "../hook";
import { type McpSearchEngine, parseMcpSearchEngines } from "./engines";
import { isServerReady, mcpEngineSearch } from "./search";

function registerEngine(host: SearchHost, engine: McpSearchEngine): void {
	const { id, label, description, server } = engine;
	const search = mcpEngineSearch(engine);
	host.registerSearchProvider(id, {
		label,
		description,
		keyless: false,
		isAvailable: () => isServerReady(server),
		search: async request => {
			const { provider: _provider, ...result } = await guardErrors(id, label, guard => search(request, guard));
			return result;
		},
	});
}

/** Registers the configured engines; a faulty or refused one is reported and leaves the others in place. */
export function registerMcpSearch(host: SearchHost): void {
	const { engines, problems } = parseMcpSearchEngines(userConfigValue("providers.mcpSearch"));
	for (const problem of problems) host.logger.error(`omp-search: ${problem}`);
	for (const engine of engines) {
		try {
			registerEngine(host, engine);
		} catch (error) {
			host.logger.error(
				`omp-search: ${engine.id} is not registered: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}
