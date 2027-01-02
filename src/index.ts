/**
 * omp-search: web search providers for omp.
 *
 * An omp with the `registerSearchProvider` extension API gets each engine as a
 * provider of its own `web_search`. Any other omp gets the same engines through
 * one tool, see `./stock`. Both get the lookup tool when the user turns it on.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { SearchHost } from "./hook";
import { readLookupConfig } from "./lookup/config";
import { registerProviders } from "./register";

/** Registers the lookup tool if the user turned it on; a failure leaves the search providers in place. */
async function registerLookup(pi: ExtensionAPI): Promise<void> {
	const { config, problems } = readLookupConfig();
	for (const problem of problems) pi.logger.error(`omp-search: ${problem}`);
	if (!config) return;
	try {
		// Not a static import, for the same reason as `./stock` below.
		const { registerLookupTool } = await import("./lookup/tool");
		registerLookupTool(pi, config);
	} catch (error) {
		pi.logger.error(
			`omp-search: the lookup tool is not registered: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export default async function searchExtension(pi: ExtensionAPI): Promise<void> {
	if (typeof (pi as Partial<SearchHost>).registerSearchProvider === "function") {
		registerProviders(pi as unknown as SearchHost);
	} else {
		// Not a static import: it uses omp modules that an omp with the API need not serve.
		const { registerOnStockHost } = await import("./stock");
		registerOnStockHost(pi);
	}
	await registerLookup(pi);
}
