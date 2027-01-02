/** The extension in the installed omp's own extension loader, model registry and web search, with made-up servers. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import searchExtension from "../src/index";
import type { FetchImpl } from "../src/search/types";
import { answering, failure, hanging, isolate, load, MODELS } from "./helpers";
import { HIT, loadMcp, MCP_URL, mcpConfig, mcpServer } from "./mcp-helpers";

const { writeConfig } = isolate();

const KEY = "stock-key-fake";
const KEY_VARIABLES = ["SERPAPI_API_KEY", "CONTEXT7_API_KEY", "MISTRAL_API_KEY"];
const savedKeys = new Map(KEY_VARIABLES.map(name => [name, process.env[name]]));
const realFetch = globalThis.fetch;

let settings: Settings;
let authStorage: AuthStorage;
let registry: ModelRegistry;

beforeAll(async () => {
	resetSettingsForTest();
	settings = await Settings.init({ inMemory: true, cwd: os.tmpdir() });
});
beforeEach(async () => {
	for (const name of KEY_VARIABLES) delete process.env[name];
	authStorage = await AuthStorage.create(":memory:");
	registry = new ModelRegistry(authStorage, undefined, { settings });
});
afterEach(() => {
	globalThis.fetch = realFetch;
	for (const id of ["providers.webKeyless", "providers.webSearchTimeoutSeconds", "models.offline"]) {
		lookup(id)!.clearOverride(settings);
	}
	// Provider rules are process-wide: without this they would reach the next test's registry.
	registry.syncExtensionSources([]);
	registry.dispose();
	authStorage.close();
});
afterAll(() => {
	resetSettingsForTest();
	for (const [name, value] of savedKeys) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function serve<T extends FetchImpl>(fetch: T): T {
	globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
	return fetch;
}

/** Loads the extension as omp does and hands its provider registrations to the model registry. */
async function start(factory: (pi: ExtensionAPI) => Promise<void> = searchExtension) {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, os.tmpdir(), new EventBus(), runtime);
	for (const { name, config, sourceId } of runtime.pendingProviderRegistrations) {
		registry.registerProvider(name, config, sourceId);
	}
	return { tools: extension.tools, providers: runtime.pendingProviderRegistrations.map(({ name }) => name) };
}

async function search(params: Record<string, unknown>, signal?: AbortSignal) {
	const { definition } = (await start()).tools.get("omp_search")!;
	const context = { cwd: os.tmpdir(), modelRegistry: registry, sessionManager: { getSessionId: () => "session" } };
	const result = await definition.execute("call", params, signal, undefined, context as unknown as ExtensionContext);
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	return { text, isError: result.isError === true };
}

const filing = () =>
	Response.json({
		hits: {
			hits: [
				{
					_id: "1-26-1:doc.htm",
					_source: { ciks: ["0000000042"], adsh: "1-26-1", form: "10-K", display_names: ["Found Corp"] },
				},
			],
		},
	});
const googleHit = () => Response.json({ organic_results: [{ title: "Found page", link: "https://example.com/found" }] });

describe("registration", () => {
	it("adds one tool that offers every engine, the user's MCP engines included", async () => {
		writeConfig(mcpConfig({ docs: { url: MCP_URL, tool: "find", args: { q: "{query}" }, results: { path: "items" } } }));
		const { tools } = await start();
		expect([...tools.keys()]).toEqual(["omp_search"]);
		const { description, parameters } = tools.get("omp_search")!.definition;
		// omp's schema type also covers plain JSON schemas; this one is built with `pi.zod`.
		const schema = parameters as unknown as { safeParse(value: unknown): { success: boolean } };
		const accepts = (provider: string) => schema.safeParse({ provider, query: "q" }).success;
		const ids = [...load().engines.keys()];
		expect(ids).toContain("context7");
		expect(ids).toContain("docs");
		expect(ids.filter(id => !accepts(id) || !description.includes(`- ${id}: `))).toEqual([]);
		expect(accepts("mistral")).toBe(false);
	});

	it("uses the provider API and adds no tool where omp has it", async () => {
		const engines: string[] = [];
		const { tools } = await start(pi =>
			searchExtension(Object.assign(pi, { registerSearchProvider: (id: string) => engines.push(id), registerProvider() {} })),
		);
		expect(engines).toEqual([...load().engines.keys()]);
		expect(tools.size).toBe(0);
	});

	it("leaves the model providers alone where omp cannot run their searches", async () => {
		const { tools, providers } = await start(pi => searchExtension(Object.assign(pi, { supportsCatalogRule: undefined })));
		expect(providers).toEqual([]);
		expect(tools.has("omp_search")).toBe(true);
	});
});

describe("omp_search", () => {
	it("searches without a key", async () => {
		const fetch = serve(answering(filing));
		const { text, isError } = await search({ provider: "sec", query: "lithium" });
		expect(text).toContain("Found Corp");
		expect(isError).toBe(false);
		expect(fetch.calls.map(({ url }) => url.host)).toEqual(["efts.sec.gov"]);
	});

	it("takes a key from the environment", async () => {
		process.env.CONTEXT7_API_KEY = KEY;
		const fetch = serve(
			answering(() =>
				Response.json({
					libraryId: "/found/docs",
					codeSnippets: [],
					infoSnippets: [
						{ pageId: "https://example.com/doc", breadcrumb: "Doc", content: "Documented text", contentTokens: 2, rank: 1 },
					],
				}),
			),
		);
		expect((await search({ provider: "context7", query: "/found/docs how to start" })).text).toContain("Documented text");
		expect(fetch.calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
	});

	it("takes a key omp holds before the environment's", async () => {
		process.env.SERPAPI_API_KEY = "environment-key-fake";
		authStorage.keys.setRuntime("serpapi", KEY);
		const fetch = serve(answering(googleHit));
		expect((await search({ provider: "serpapi", query: "lithium" })).text).toContain("https://example.com/found");
		expect(fetch.calls[0]!.url.searchParams.get("api_key")).toBe(KEY);
	});

	it("reads the user's settings", async () => {
		writeConfig("papers:\n  sources: crossref\n");
		const fetch = serve(
			answering(() => Response.json({ message: { items: [{ DOI: "10.1234/found", title: ["Found paper"] }] } })),
		);
		expect((await search({ provider: "papers", query: "stock settings" })).text).toContain("Found paper");
		expect(fetch.calls.map(({ url }) => url.host)).toEqual(["api.crossref.org"]);
	});

	it("searches the user's MCP server", async () => {
		writeConfig(mcpConfig({ docs: { url: MCP_URL, tool: "find", args: { q: "{query}" }, results: { path: "items" } } }));
		expect(loadMcp().errors).toEqual([]);
		serve(mcpServer());
		expect((await search({ provider: "docs", query: "bun release" })).text).toContain(HIT.url);
	});

	it("names the missing key and sends nothing", async () => {
		const fetch = serve(answering(googleHit));
		const { text, isError } = await search({ provider: "serpapi-news", query: "lithium" });
		expect(text).toContain("SERPAPI_API_KEY");
		expect(isError).toBe(true);
		expect(fetch.calls).toEqual([]);
	});

	it.each([
		["providers.webKeyless", false, "providers.webKeyless is off"],
		["models.offline", true, "offline mode"],
	])("sends nothing with %s set to %p", async (id, value, reason) => {
		lookup(id)!.override(settings, value);
		const fetch = serve(answering(filing));
		const { text, isError } = await search({ provider: "sec", query: "lithium" });
		expect(text).toContain(reason);
		expect(isError).toBe(true);
		expect(fetch.calls).toEqual([]);
	});

	it("reports a failure without the key", async () => {
		process.env.SERPAPI_API_KEY = KEY;
		serve(answering(() => Response.json({ error: `refused ${KEY}` }, { status: 500 })));
		const { text, isError } = await search({ provider: "serpapi", query: "lithium" });
		expect(text).toContain("SerpApi error (500)");
		expect(text).not.toContain(KEY);
		expect(isError).toBe(true);
	});

	it("keeps results inside the requested site", async () => {
		process.env.SERPAPI_API_KEY = KEY;
		serve(answering(googleHit));
		const { text } = await search({ provider: "serpapi", query: "lithium site:other.example" });
		expect(text).toContain("No results from SerpApi matched");
		expect(text).not.toContain("https://example.com/found");
	});

	it("ends a cancelled search as cancelled", async () => {
		const stop = new AbortController();
		serve((input, init) => {
			queueMicrotask(() => stop.abort());
			return hanging(input, init);
		});
		expect((await failure(search({ provider: "sec", query: "lithium" }, stop.signal))).name).toBe("AbortError");
	});

	it("stops at omp's search timeout", async () => {
		lookup("providers.webSearchTimeoutSeconds")!.override(settings, 0.05);
		serve(hanging);
		const { text, isError } = await search({ provider: "sec", query: "lithium" });
		expect(text).toContain("timed out");
		expect(isError).toBe(true);
	});
});

describe("model providers in web_search", () => {
	it("marks their models as able to search and takes over the request", async () => {
		const names = Object.keys(MODELS);
		const roster = (provider: string) => registry.getAll().filter(model => model.provider === provider);
		const endpoints = (provider: string) => roster(provider).map(({ id, baseUrl }) => `${id} ${baseUrl}`);
		const before = names.map(endpoints);
		expect(before.filter(models => models.length === 0)).toEqual([]);

		const { providers } = await start();
		expect(providers.sort()).toEqual(names.toSorted());
		for (const provider of names) {
			expect(registry.getProviderWebSearch(provider)).toBeFunction();
			expect(roster(provider).filter(model => model.webSearch === undefined).map(({ id }) => id)).toEqual([]);
		}
		expect(names.map(endpoints)).toEqual(before);
	});

	it("searches with the provider's own model and key", async () => {
		await start();
		authStorage.keys.setRuntime("mistral", KEY);
		const fetch = serve(
			answering(() =>
				Response.json({
					outputs: [
						{
							type: "message.output",
							content: [{ type: "tool_reference", url: "https://example.com/found", title: "Found page" }],
						},
					],
				}),
			),
		);
		const { details } = await runSearchQuery(
			{ query: "lithium", model: "mistral/mistral-large-latest" },
			{ modelRegistry: registry, settings },
		);
		expect(details.error).toBeUndefined();
		expect(details.response.sources.map(({ url }) => url)).toEqual(["https://example.com/found"]);
		expect(fetch.calls.map(({ url }) => url.href)).toEqual(["https://api.mistral.ai/v1/conversations"]);
		expect(fetch.calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
	});

	it("reports an empty answer under the provider's own name", async () => {
		await start();
		authStorage.keys.setRuntime("mistral", KEY);
		serve(answering(() => Response.json({ outputs: [] })));
		const { details } = await runSearchQuery(
			{ query: "lithium", model: "mistral/mistral-large-latest" },
			{ modelRegistry: registry, settings },
		);
		expect(details.error).toBe("Mistral returned no sources");
	});
});
