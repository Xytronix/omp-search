/** Searches on a local MCP server, a real process started for each search. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { failure, isolate } from "./helpers";
import { loadMcp, mcpConfig, runMcp } from "./mcp-helpers";

const { writeConfig } = isolate();
const SERVER = path.join(import.meta.dir, "fixtures/mcp-server.ts");
const KEY = "server-key-fake";
let dir = "";
let pidFile = "";

beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-search-mcp-"));
	pidFile = path.join(dir, "pid");
});
beforeEach(() => {
	process.env.MCP_TEST_KEY = KEY;
	process.env.MCP_TEST_UNRELATED = "ambient-secret";
});
afterEach(() => {
	delete process.env.MCP_TEST_KEY;
	delete process.env.MCP_TEST_UNRELATED;
	fs.rmSync(pidFile, { force: true });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function engine(mode: string, ...args: string[]) {
	writeConfig(
		mcpConfig({
			local: {
				// Bun would otherwise load a `.env` of the directory it runs in.
				command: [process.execPath, "--no-env-file", SERVER, mode, pidFile, ...args],
				env: { SERVER_KEY: "${MCP_TEST_KEY}" },
				tool: "find",
				args: { q: "{query}" },
				results: { path: "items", answer: "seen" },
			},
		}),
	);
	const { engines, errors } = loadMcp();
	expect(errors).toEqual([]);
	return engines.get("local")!;
}

/** Waits for the server's process to be gone. It is no child of the test, so only polling can tell. */
async function gone(): Promise<void> {
	const pid = Number(fs.readFileSync(pidFile, "utf8"));
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch {
			return;
		}
		await Bun.sleep(20);
	}
}

it("starts the server without a shell and with only the variables it needs", async () => {
	const literal = `$(touch ${dir}/shell); echo > ${dir}/shell`;
	const { answer, sources } = await runMcp(engine("answer", literal, "*"), { query: "naïve 'query'" });
	expect(sources).toMatchObject([{ title: "Found", url: "https://example.com/found", snippet: "Text" }]);
	const seen = JSON.parse(answer!);
	expect(seen.query).toBe("naïve 'query'");
	expect(seen.args).toEqual([literal, "*"]);
	expect(fs.existsSync(path.join(dir, "shell"))).toBe(false);
	expect(seen.cwd).toBe(fs.realpathSync(os.homedir()));
	expect(seen.env.SERVER_KEY).toBe(KEY);
	expect(seen.env).not.toHaveProperty("MCP_TEST_KEY");
	expect(JSON.stringify(seen.env)).not.toContain("ambient-secret");
	await gone();
});

it("reports a server that exits, without what it wrote to stderr", async () => {
	const error = await failure(runMcp(engine("crash")));
	expect(error.message).toContain("exited with code 3");
	expect(error.message).not.toContain(KEY);
});

it("stops a server that does not stop writing", async () => {
	const error = await failure(runMcp(engine("flood")));
	expect(error.message).toContain("more than 4 MiB");
	await gone();
});

it("ends a server that ignores the end of the search", async () => {
	const error = await failure(runMcp(engine("stubborn"), { timeoutMs: 1_500 }));
	expect(error.name).toBe("TimeoutError");
	await gone();
});

it("reports a program that is not installed", async () => {
	writeConfig(mcpConfig({ local: { command: ["omp-search-no-such-program"], tool: "find", args: { q: "{query}" } } }));
	const error = await failure(runMcp(loadMcp().engines.get("local")!));
	expect(error.message).toContain("command was not found");
});
