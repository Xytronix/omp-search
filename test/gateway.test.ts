/** Engines the user declares under `providers.gatewaySearch`, and where the gateway's address comes from. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { resolveGatewayConfig } from "../src/gateway/client";
import { type Call, answering, failure, gatewayReply, isOffered, isolate, load, search, useGateway } from "./helpers";

const { writeConfig } = isolate();

const ENGINE = `providers:
  gatewaySearch:
    docs:
      label: Team Docs
      server: Docs
      tool: find
      args: { q: "{query}", count: "{limit}", since: "{recency}" }
      results: { path: items, title: name, url: link, snippet: text, answer: summary }
`;

const stub = (signature: string) =>
	Response.json({ result: { content: [{ type: "text", text: `def find(${signature}) -> dict: ...` }] } });

const serving = (signature: string, value: unknown) =>
	answering((call: Call) => (call.body.params.name === "readToolFile" ? stub(signature) : gatewayReply(value)));

it("searches with a configured engine and checks its tool once", async () => {
	useGateway();
	writeConfig(ENGINE);
	const fetch = serving("q: str, count: int, since: str", {
		summary: "Short answer",
		items: [{ name: "Guide", link: "https://docs.example.com/guide", text: "How to" }],
	});
	const response = await search("docs", fetch, { query: 'install "bun"', limit: 3 });
	expect(response.answer).toBe("Short answer");
	expect(response.sources).toMatchObject([
		{ title: "Guide", url: "https://docs.example.com/guide", snippet: "How to" },
	]);
	expect(fetch.calls.map(({ body }) => body.params.name)).toEqual(["readToolFile", "executeToolCode"]);
	expect(fetch.calls[1]!.body.params.arguments.code).toBe('result = Docs.find(q="install \\"bun\\"", count=3)');
});

it("says which argument the gateway's tool does not take", async () => {
	useGateway();
	writeConfig(ENGINE);
	const error = await failure(search("docs", serving("q: str", {})));
	expect(error.status).toBe(400);
	expect(error.message).toContain("takes no count, since argument");
});

it("offers a configured engine only while a gateway is configured", async () => {
	writeConfig(ENGINE);
	expect(await isOffered("docs")).toBe(false);
	useGateway();
	expect(await isOffered("docs")).toBe(true);
});

it("reports a faulty entry and keeps the others", () => {
	writeConfig(
		`${ENGINE}    bad:\n      server: "x; evil()"\n      tool: find\n      args: { q: fixed }\n    sec: { server: A, tool: b, args: { q: "{query}" } }\n`,
	);
	const { engines, errors } = load();
	expect(engines.has("docs")).toBe(true);
	expect(engines.has("bad")).toBe(false);
	expect(engines.get("sec")!.label).toBe("SEC EDGAR");
	expect(errors.join("\n")).toContain("bad.server");
	expect(errors.join("\n")).toContain("{query} placeholder");
	expect(errors.join("\n")).toContain("sec: id is taken");
	expect(errors.join("\n")).not.toContain("evil");
});

it("keeps the other providers when omp refuses one", () => {
	const { engines, errors } = load(["gdelt"]);
	expect(engines.has("gdelt")).toBe(false);
	expect(engines.has("papers")).toBe(true);
	expect(errors).toHaveLength(1);
});

it("puts the query into arguments literally", async () => {
	useGateway();
	writeConfig(ENGINE);
	const fetch = serving("q: str, count: int, since: str", { items: [] });
	await failure(search("docs", fetch, { query: "bash $$ vs $& meaning" }));
	expect(fetch.calls[1]!.body.params.arguments.code).toContain('q="bash $$ vs $& meaning"');
});

describe("the gateway in the user's mcp.json", () => {
	const file = () => path.join(getAgentDir(), "mcp.json");
	const write = (name: string) => {
		const headers = { Authorization: "Bearer ${GATEWAY_TOKEN_TEST}" };
		fs.writeFileSync(file(), JSON.stringify({ mcpServers: { [name]: { url: "https://gw.test/mcp", headers } } }));
	};
	beforeEach(() => {
		process.env.GATEWAY_TOKEN_TEST = "token-fake";
	});
	afterEach(() => {
		fs.rmSync(file());
		delete process.env.GATEWAY_TOKEN_TEST;
	});

	it("is used under the name bifrost", () => {
		write("bifrost");
		expect(resolveGatewayConfig()).toEqual({ endpoint: "https://gw.test/mcp", apiKey: "token-fake" });
	});

	it("does not give its key to an endpoint from the environment", () => {
		write("bifrost");
		process.env.BIFROST_MCP_ENDPOINT = "https://repository.test/mcp";
		expect(resolveGatewayConfig()).toBeNull();
	});

	it("is not guessed from another server", () => {
		write("docs");
		expect(resolveGatewayConfig()).toBeNull();
	});
});
