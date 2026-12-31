/** What `providers.mcpSearch` accepts, and when its engines are offered. */
import { afterEach, describe, expect, it } from "bun:test";
import { isolate, load } from "./helpers";
import { isMcpOffered, loadMcp, MCP_URL, mcpConfig } from "./mcp-helpers";

const { writeConfig } = isolate();
const args = { q: "{query}" };
const REMOTE = { url: MCP_URL, tool: "find", args };

afterEach(() => {
	delete process.env.MCP_TEST_TOKEN;
});

const problemsOf = (entry: Record<string, unknown>): string => {
	writeConfig(mcpConfig({ docs: entry }));
	const { engines, errors } = loadMcp();
	expect(engines.size).toBe(0);
	return errors.join("\n");
};

it("does nothing without a setting", () => {
	expect(loadMcp()).toEqual({ engines: new Map(), errors: [] });
});

it("registers remote and local servers, never as keyless", () => {
	writeConfig(
		mcpConfig({
			docs: { ...REMOTE, label: "Team Docs", description: "Our docs" },
			local: { command: [process.execPath, "server.ts"], tool: "notes/find-all", args: { "search.query": "{query}" } },
		}),
	);
	const { engines, errors } = loadMcp();
	expect(errors).toEqual([]);
	expect([...engines.keys()]).toEqual(["docs", "local"]);
	expect(engines.get("docs")).toMatchObject({ label: "Team Docs", description: "Our docs", keyless: false });
});

it("keeps the good entries when one is faulty and one is refused by omp", () => {
	writeConfig(mcpConfig({ docs: REMOTE, bad: { ...REMOTE, tool: "no spaces" }, brave: REMOTE }));
	const { engines, errors } = loadMcp(["brave"]);
	expect([...engines.keys()]).toEqual(["docs"]);
	expect(errors).toHaveLength(2);
	expect(errors[0]).toContain("providers.mcpSearch.bad.tool");
	expect(errors[1]).toContain("brave is not registered");
});

describe("a secret written into the config", () => {
	it.each<[string, Record<string, unknown>]>([
		["headers", { ...REMOTE, headers: { Authorization: "Bearer pasted-secret" } }],
		["env", { command: ["server"], tool: "find", args, env: { KEY: "pasted-secret" } }],
		["url", { ...REMOTE, url: "https://user:pasted-secret@mcp.test/mcp" }],
	])("is refused in %s without being repeated", (_where, entry) => {
		const problems = problemsOf(entry);
		expect(problems).toContain("providers.mcpSearch.docs.");
		expect(problems).not.toContain("pasted-secret");
	});
});

it.each<[string, Record<string, unknown>, string]>([
	["both url and command", { ...REMOTE, command: ["server"] }, "either url or command"],
	["neither url nor command", { tool: "find", args }, "either url or command"],
	["another protocol", { ...REMOTE, url: "file:///etc/passwd" }, "http or https"],
	[
		"a header sent in the clear",
		{ ...REMOTE, url: "http://mcp.test/mcp", headers: { "X-Key": "${MCP_TEST_TOKEN}" } },
		"must use https",
	],
	["a header of the transport", { ...REMOTE, headers: { "mcp-session-id": "${MCP_TEST_TOKEN}" } }, "set by the transport"],
	["a header name with a line break", { ...REMOTE, headers: { "X\r\nY": "${MCP_TEST_TOKEN}" } }, "valid header name"],
	["a command line in one string", { command: "server --flag", tool: "find", args }, "list of strings"],
	["a program of the project", { command: ["./server"], tool: "find", args }, "absolute path"],
	["a variable in the command", { command: ["server", "${MCP_TEST_TOKEN}"], tool: "find", args }, "through env"],
	["no query", { ...REMOTE, args: { q: "fixed" } }, "{query} placeholder"],
	[
		"an unknown key",
		{ ...REMOTE, server: "Docs" },
		"server is not a known key (label, description, url, headers, command, env, tool, args, results, maxResults)",
	],
	["an argument name with a space", { ...REMOTE, args: { "a b": "{query}" } }, "argument names must match"],
	["an unknown placeholder", { ...REMOTE, args: { ...args, page: "{page}" } }, "unknown placeholder {page}"],
	["a limit inside a string", { ...REMOTE, args: { ...args, count: "top {limit}" } }, "must be the whole value"],
	["an unknown result key", { ...REMOTE, results: { link: "href" } }, "results.link is not a known key"],
	["a result field that is no name", { ...REMOTE, results: { url: "a.b()" } }, "results.url must be a field name"],
	["more results than the ceiling", { ...REMOTE, maxResults: 51 }, "integer from 1 to 50"],
])("refuses %s", (_what, entry, problem) => {
	expect(problemsOf(entry)).toContain(problem);
});

it("allows headers over http to this machine", () => {
	writeConfig(mcpConfig({ docs: { ...REMOTE, url: "http://127.0.0.1:8080/mcp", headers: { "X-Key": "${MCP_TEST_TOKEN}" } } }));
	expect(loadMcp().errors).toEqual([]);
});

it("offers an engine only while its variables are set", async () => {
	writeConfig(mcpConfig({ docs: { ...REMOTE, headers: { Authorization: "Bearer ${MCP_TEST_TOKEN}" } } }));
	expect(await isMcpOffered("docs")).toBe(false);
	process.env.MCP_TEST_TOKEN = "token-fake";
	expect(await isMcpOffered("docs")).toBe(true);
});

it("offers a local server only while its program is installed", async () => {
	writeConfig(
		mcpConfig({
			here: { command: [process.execPath], tool: "find", args },
			missing: { command: ["omp-search-no-such-program"], tool: "find", args },
		}),
	);
	expect(await isMcpOffered("here")).toBe(true);
	expect(await isMcpOffered("missing")).toBe(false);
});

it("registers configured engines next to the extension's own", () => {
	writeConfig(mcpConfig({ docs: REMOTE }));
	const { engines, errors } = load();
	expect(errors).toEqual([]);
	expect(engines.has("docs")).toBe(true);
	expect(engines.get("sec")!.label).toBe("SEC EDGAR");
});

it("refuses an id of the extension's own and does not repeat a faulty tool name", () => {
	writeConfig(mcpConfig({ docs: REMOTE, sec: REMOTE, bad: { ...REMOTE, tool: "x; evil()" } }));
	const { engines, errors } = loadMcp();
	expect([...engines.keys()]).toEqual(["docs"]);
	expect(errors).toHaveLength(2);
	expect(errors.join("\n")).toContain("providers.mcpSearch.sec: id is taken");
	expect(errors.join("\n")).toContain("providers.mcpSearch.bad.tool");
	expect(errors.join("\n")).not.toContain("evil");
});
