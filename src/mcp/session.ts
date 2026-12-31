/**
 * One conversation with an MCP server, over either transport.
 *
 * It opens with the `initialize` handshake. Revision 2026-07-28 dropped the
 * handshake for metadata on every request, so a server that refuses
 * `initialize` is asked whether it speaks that revision (`server/discover`).
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { McpError, type McpTransport, type RpcResult } from "./wire";

const CLIENT_INFO = { name: "omp-search", version: "0.2.0" };
/** Handshake revisions, the preferred one first. */
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const STATELESS_VERSION = "2026-07-28";
const HEADER_MISMATCH = -32020;

const MAX_TOOL_PAGES = 20;
const HEADER_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const MAX_SCHEMA_DEPTH = 8;

/** A tool argument that a stateless server wants repeated in the header `Mcp-Param-<name>`. */
export interface HeaderParam {
	name: string;
	path: readonly string[];
}

/** The arguments a tool's schema marks with `x-mcp-header`. */
export function headerParams(schema: unknown): HeaderParam[] {
	const found: HeaderParam[] = [];
	const seen = new Set<string>();
	const visit = (node: unknown, path: readonly string[]): void => {
		if (!isRecord(node) || !isRecord(node.properties) || path.length >= MAX_SCHEMA_DEPTH) return;
		for (const [key, property] of Object.entries(node.properties)) {
			if (!isRecord(property)) continue;
			const name = property["x-mcp-header"];
			if (name !== undefined) {
				if (
					typeof name !== "string" ||
					!HEADER_TOKEN.test(name) ||
					seen.has(name.toLowerCase()) ||
					!["string", "integer", "boolean"].includes(property.type as string)
				) {
					throw new McpError("describes the tool with an invalid x-mcp-header", { status: 502 });
				}
				seen.add(name.toLowerCase());
				found.push({ name, path: [...path, key] });
			}
			visit(property, [...path, key]);
		}
	};
	visit(schema, []);
	return found;
}

function headerValue(value: string): string {
	const plain = /^[\x21-\x7e](?:[\x20-\x7e\t]*[\x21-\x7e])?$/.test(value) && !/^=\?base64\?.*\?=$/.test(value);
	return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export class McpSession {
	/** Whether the server speaks the revision without a handshake. */
	stateless = false;
	#lastId = 0;
	/** Request the server still works on. */
	#pending?: number;
	readonly #transport: McpTransport;

	constructor(transport: McpTransport) {
		this.#transport = transport;
	}

	async #request(
		method: string,
		params: Record<string, unknown>,
		headers: Record<string, string> = {},
	): Promise<RpcResult> {
		const id = ++this.#lastId;
		if (this.stateless) {
			params = {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": STATELESS_VERSION,
					"io.modelcontextprotocol/clientInfo": CLIENT_INFO,
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			};
			headers = { ...headers, "Mcp-Method": method };
		}
		// The protocol does not allow cancelling the handshake.
		if (method !== "initialize") this.#pending = id;
		try {
			const result = await this.#transport.request(id, { jsonrpc: "2.0", id, method, params }, headers);
			this.#pending = undefined;
			return result;
		} catch (error) {
			if (error instanceof McpError) this.#pending = undefined;
			throw error;
		}
	}

	/** Agrees on a protocol revision; `stateless` says what an earlier session found out. */
	async open(stateless = false): Promise<void> {
		if (stateless) {
			this.#useStateless();
			return;
		}
		try {
			await this.#initialize();
		} catch (error) {
			const refused =
				error instanceof McpError &&
				error.info.code !== undefined &&
				[undefined, 400, 404, 405].includes(error.info.status);
			if (!refused || !(await this.#speaksStateless())) throw error;
		}
	}

	#useStateless(): void {
		this.stateless = true;
		this.#transport.version = STATELESS_VERSION;
	}

	async #initialize(): Promise<void> {
		const { protocolVersion } = await this.#request("initialize", {
			protocolVersion: HANDSHAKE_VERSIONS[0],
			capabilities: {},
			clientInfo: CLIENT_INFO,
		});
		if (typeof protocolVersion !== "string" || !HANDSHAKE_VERSIONS.includes(protocolVersion)) {
			throw new McpError(`speaks none of the supported MCP revisions (${HANDSHAKE_VERSIONS.join(", ")})`, {
				status: 502,
			});
		}
		this.#transport.version = protocolVersion;
		await this.#transport.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
	}

	async #speaksStateless(): Promise<boolean> {
		this.#useStateless();
		try {
			const { supportedVersions } = await this.#request("server/discover", {});
			return Array.isArray(supportedVersions) && supportedVersions.includes(STATELESS_VERSION);
		} catch (error) {
			if (error instanceof McpError) return false;
			throw error;
		}
	}

	/** Input schema of the tool `name`. */
	async toolSchema(name: string): Promise<unknown> {
		let cursor: string | undefined;
		for (let page = 0; page < MAX_TOOL_PAGES; page++) {
			const result = await this.#request("tools/list", cursor === undefined ? {} : { cursor });
			const tools = Array.isArray(result.tools) ? result.tools : [];
			const tool = tools.find(entry => isRecord(entry) && entry.name === name);
			if (tool) return tool.inputSchema;
			if (typeof result.nextCursor !== "string") break;
			cursor = result.nextCursor;
		}
		throw new McpError(`does not offer the tool ${name}`, { status: 404 });
	}

	async callTool(name: string, args: Record<string, unknown>, mirrored: readonly HeaderParam[]): Promise<RpcResult> {
		const headers: Record<string, string> = {};
		if (this.stateless) {
			headers["Mcp-Name"] = headerValue(name);
			for (const param of mirrored) {
				let value: unknown = args;
				for (const key of param.path) value = isRecord(value) ? value[key] : undefined;
				if (value !== undefined && value !== null) headers[`Mcp-Param-${param.name}`] = headerValue(String(value));
			}
		}
		let result: RpcResult;
		try {
			result = await this.#request("tools/call", { name, arguments: args }, headers);
		} catch (error) {
			// The tool's schema changed since it was read.
			if (error instanceof McpError && error.info.code === HEADER_MISMATCH) {
				throw new McpError(error.message, { ...error.info, retry: true });
			}
			throw error;
		}
		if (result.resultType === "input_required") {
			throw new McpError("asks for more input, which a search cannot give", { status: 502 });
		}
		return result;
	}

	close(): Promise<void> {
		return this.#transport.close(this.#pending);
	}
}
