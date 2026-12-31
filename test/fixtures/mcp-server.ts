/**
 * An MCP server on standard streams for the tests. The first argument says how
 * it behaves, the second one names a file that gets its process id.
 */
import * as fs from "node:fs";
import * as readline from "node:readline";

const [mode, pidFile, ...rest] = process.argv.slice(2);
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

if (mode === "stubborn") {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1_000);
}

for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize") {
		console.log("a log line that is not JSON");
		send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} } } });
	} else if (method === "tools/list") {
		send({ id, result: { tools: [{ name: "find", inputSchema: { type: "object", properties: { q: {} } } }] } });
	} else if (method === "tools/call") {
		if (mode === "crash") {
			console.error(`key is ${process.env.SERVER_KEY}`);
			process.exit(3);
		}
		if (mode === "stubborn") continue;
		if (mode === "flood") {
			for (let sent = 0; sent < 6; sent++) process.stdout.write("x".repeat(1024 * 1024));
			continue;
		}
		// PATH can be longer than the text the client keeps.
		const { PATH: _path, ...env } = process.env;
		const seen = { query: params.arguments.q, args: rest, cwd: process.cwd(), env };
		const hit = { title: "Found", url: "https://example.com/found", snippet: "Text" };
		send({ id, result: { structuredContent: { items: [hit], seen: JSON.stringify(seen) } } });
	}
}
