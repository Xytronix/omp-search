/** A search over one configured MCP tool (see `./engines`). */
import type { Guard } from "../guard";
import { type SearchParams, SearchProviderError, type SearchResponse } from "../search/types";
import { classifyProviderHttpError, withHardTimeout } from "../search/utils";
import { asRecord } from "../search/values";
import { renderToolArgs } from "./arguments";
import { envValue, type EnvReference, type McpSearchEngine, type McpServer } from "./engines";
import { HttpTransport } from "./http";
import { decodeJsonText, normalizeToolResult, plainText } from "./results";
import { type HeaderParam, headerParams, McpSession } from "./session";
import { findProgram, StdioTransport } from "./stdio";
import { McpError, type McpTransport, type RpcResult } from "./wire";

/** Most characters of a tool's arguments, which hold the query. */
const MAX_ARGUMENT_CHARS = 64 * 1024;
const MAX_DETAIL_CHARS = 300;
/** Shortest value in an address's query string that is treated as a secret. */
const MIN_URL_SECRET_CHARS = 8;
const INVALID_PARAMS = -32602;

function references(server: McpServer): readonly EnvReference[] {
	return server.transport === "http" ? server.headers : server.env;
}

/** Whether the server's variables are set and, for a local one, its program is installed. */
export function isServerReady(server: McpServer): boolean {
	return (
		references(server).every(({ variable }) => envValue(variable) !== undefined) &&
		(server.transport === "http" || findProgram(server.command[0]) !== undefined)
	);
}

/** Values for the server's headers or variables, each remembered by the guard. */
export function resolveReferences(server: McpServer, guard: Guard): Record<string, string> {
	return Object.fromEntries(
		references(server).map(({ name, variable, scheme }) => {
			let value = envValue(variable);
			if (value === undefined) throw new McpError(`needs the environment variable ${variable}`, { status: 401 });
			guard.keep(value);
			if (server.transport === "http") {
				value = guard.keep(value.trim());
				if (!/^[\x20-\x7e]+$/.test(value)) {
					throw new McpError(`cannot send ${variable}: it holds characters a header does not allow`, { status: 401 });
				}
			}
			return [name, scheme ? `${scheme} ${value}` : value];
		}),
	);
}

function connect(server: McpServer, params: SearchParams, signal: AbortSignal, guard: Guard): McpTransport {
	const values = resolveReferences(server, guard);
	if (server.transport === "stdio") return new StdioTransport({ command: server.command, env: values, signal });
	for (const value of new URL(server.url).searchParams.values()) {
		if (value.length >= MIN_URL_SECRET_CHARS) guard.keep(value);
	}
	return new HttpTransport({
		url: server.url,
		headers: values,
		fetch: params.fetch ?? fetch,
		signal,
		keep: guard.keep,
	});
}

/** Refuses arguments the tool's schema does not know, which a server might silently ignore. */
function checkArguments(engine: McpSearchEngine, schema: unknown): void {
	const record = asRecord(schema);
	const properties = asRecord(record?.properties);
	if (!record || !properties) return;
	const open =
		record.additionalProperties === true ||
		asRecord(record.additionalProperties) !== null ||
		["patternProperties", "$ref", "allOf", "anyOf", "oneOf"].some(key => record[key] !== undefined);
	if (open) return;
	const unknown = Object.keys(engine.args).filter(name => !Object.hasOwn(properties, name));
	if (unknown.length === 0) return;
	const known = Object.keys(properties).join(", ").slice(0, MAX_DETAIL_CHARS) || "none";
	throw new SearchProviderError(
		engine.id,
		`${engine.label}: ${engine.tool} takes no ${unknown.join(", ")} argument (it takes: ${known})`,
		400,
	);
}

function contentTexts(result: RpcResult): string[] {
	const parts = Array.isArray(result.content) ? result.content : [];
	return parts.flatMap(part => {
		const record = asRecord(part);
		return record?.type === "text" && typeof record.text === "string" ? record.text : [];
	});
}

/**
 * The value a tool returned, from its structured content or else its text.
 * FastMCP servers wrap a return value that is no object as `{"result": …}`, and
 * send a list as one text part per item, so a list of one looks like its item.
 */
function returnedValue(result: RpcResult, { path, url }: McpSearchEngine["results"]): unknown {
	let value = result.structuredContent;
	if (value === undefined || value === null) {
		const texts = contentTexts(result);
		if (texts.length === 0) return path === undefined ? [] : { [path]: [] };
		const documents = texts.map(decodeJsonText).filter(document => document !== undefined);
		if (documents.length === 0) return texts.join("\n");
		value = documents.length === 1 ? documents[0] : documents;
		if (path === undefined && typeof asRecord(value)?.[url] === "string") return [value];
	}
	const record = asRecord(value);
	const wrapped = record && path !== "result" && Object.keys(record).length === 1 && "result" in record;
	return wrapped ? record.result : value;
}

/** What an engine learned about its server, so that later searches skip the questions. */
interface ServerFacts {
	stateless: boolean;
	mirrored: readonly HeaderParam[];
}

/** Search function of a configured engine; the server is asked for the tool before the first search. */
export function mcpEngineSearch(
	engine: McpSearchEngine,
): (params: SearchParams, guard: Guard) => Promise<SearchResponse> {
	let facts: ServerFacts | undefined;
	return async (params, guard) => {
		const { args, numResults } = renderToolArgs(engine, params);
		if (JSON.stringify(args).length > MAX_ARGUMENT_CHARS) {
			throw new SearchProviderError(engine.id, `${engine.label}: the query is too long`, 400);
		}
		const signal = withHardTimeout(params.signal, params.timeoutMs);
		// Secrets go before the cut, which could otherwise leave the first half of one.
		const clean = (detail: string): string | undefined => plainText(guard.clean(detail), MAX_DETAIL_CHARS);

		const call = async (): Promise<RpcResult> => {
			const session = new McpSession(connect(engine.server, params, signal, guard));
			try {
				const known = facts;
				await session.open(known?.stateless);
				let mirrored = known?.mirrored;
				if (!mirrored) {
					const schema = await session.toolSchema(engine.tool);
					checkArguments(engine, schema);
					mirrored = session.stateless && engine.server.transport === "http" ? headerParams(schema) : [];
				}
				const result = await session.callTool(engine.tool, args, mirrored);
				facts = { stateless: session.stateless, mirrored };
				return result;
			} catch (error) {
				// The server may have changed: the next attempt asks again.
				facts = undefined;
				throw error;
			} finally {
				const closed = session.close();
				if (!signal.aborted) await closed;
			}
		};

		let result: RpcResult;
		try {
			result = await call().catch(error => {
				if (error instanceof McpError && error.info.retry && !signal.aborted) return call();
				throw error;
			});
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			if (!(error instanceof McpError)) throw error;
			const { status, code, body, detail } = error.info;
			const classified =
				status !== undefined && body !== undefined ? classifyProviderHttpError(engine.id, status, body) : null;
			if (classified) throw classified;
			const said = detail && clean(detail);
			throw new SearchProviderError(
				engine.id,
				`${engine.label} ${error.message}${said ? `: ${said}` : ""}`,
				status ?? (code === INVALID_PARAMS ? 400 : 502),
			);
		}
		if (result.isError === true) {
			const said = clean(contentTexts(result).join("\n")) ?? "the tool gave no reason";
			throw new SearchProviderError(engine.id, `${engine.label} failed: ${said}`, 502);
		}
		const { results } = engine;
		const value = results.format === "records" ? contentTexts(result).join("\n\n") : returnedValue(result, results);
		return normalizeToolResult(engine, value, numResults, guard.clean);
	};
}
