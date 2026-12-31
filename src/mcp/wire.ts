/** What both MCP transports share: errors, limits, line framing and JSON-RPC dispatch. */
import { isRecord } from "@oh-my-pi/pi-utils";

/** Most bytes one search reads from a server, per request over HTTP and per process over stdio. */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** Requests a server may send while it owes an answer. */
const MAX_SERVER_REQUESTS = 20;
const MAX_ID_CHARS = 256;

interface McpErrorInfo {
	/** HTTP status, or the status the failure amounts to. */
	status?: number;
	/** JSON-RPC error code. */
	code?: number;
	/** What the server said. Untrusted and may repeat secrets: clean it before showing it. */
	detail?: string;
	/** Start of an HTTP error's body, for classification only. */
	body?: string;
	/** The request was refused before it ran, and a new session can succeed. */
	retry?: boolean;
}

/** A failure of the server or the connection; `message` is this extension's own wording. */
export class McpError extends Error {
	constructor(
		message: string,
		readonly info: McpErrorInfo = {},
	) {
		super(message);
		this.name = "McpError";
	}
}

export interface McpTransport {
	/** Protocol revision in use, once known. */
	version?: string;
	/** Sends a request and returns its result; `headers` mean something over HTTP only. */
	request(id: number, message: RpcRequest, headers?: Readonly<Record<string, string>>): Promise<RpcResult>;
	notify(message: object): Promise<void>;
	/** Ends the connection, first telling the server that request `cancelled` is no longer wanted. Never fails. */
	close(cancelled?: number): Promise<void>;
}

export interface RpcRequest {
	jsonrpc: "2.0";
	id: number;
	method: string;
	params: Record<string, unknown>;
}

export type RpcResult = Record<string, unknown>;

export function cancelNotification(requestId: number): object {
	return { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } };
}

export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The error object of a JSON-RPC message as an {@link McpError}, if it holds one. */
export function rpcError(message: unknown, status?: number): McpError | undefined {
	if (!isRecord(message) || !isRecord(message.error)) return undefined;
	const { code, message: detail } = message.error;
	return new McpError("reported an error", {
		status,
		code: typeof code === "number" ? code : undefined,
		detail: typeof detail === "string" ? detail : undefined,
	});
}

/** Wraps `send` so that a server cannot keep the client answering requests forever. */
export function limitedReplies(send: (answer: object) => void): (answer: object) => void {
	let left = MAX_SERVER_REQUESTS;
	return answer => {
		if (left-- <= 0) throw new McpError("keeps sending requests instead of answering");
		send(answer);
	};
}

/**
 * Looks for the answer to request `id` in what the server sent. Its own requests
 * get a reply (this client offers no capabilities, so only `ping` succeeds);
 * notifications and unrelated messages are passed over.
 */
export function receive(payload: unknown, id: number, reply: (answer: object) => void): RpcResult | undefined {
	for (const message of Array.isArray(payload) ? payload : [payload]) {
		if (!isRecord(message)) continue;
		if (typeof message.method === "string") {
			const asked = message.id;
			if (typeof asked !== "number" && (typeof asked !== "string" || asked.length > MAX_ID_CHARS)) continue;
			reply(
				message.method === "ping"
					? { jsonrpc: "2.0", id: asked, result: {} }
					: { jsonrpc: "2.0", id: asked, error: { code: -32601, message: "Method not found" } },
			);
			continue;
		}
		const error = rpcError(message);
		// A server that could not read the request answers without its id.
		if (message.id !== id && !(error && (message.id === null || message.id === undefined))) continue;
		if (error) throw error;
		if (!isRecord(message.result)) throw new McpError("answered without a result");
		return message.result;
	}
	return undefined;
}

/**
 * Lines of a UTF-8 stream. `budget.bytes` is shared by the streams of one answer;
 * leaving the loop, an abort and an overrun all cancel the stream.
 */
export async function* readLines(
	stream: ReadableStream<Uint8Array>,
	budget: { bytes: number },
	signal: AbortSignal,
): AsyncGenerator<string, void, undefined> {
	const reader = stream.getReader();
	const cancel = (): void => void reader.cancel().catch(() => {});
	signal.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let pending: string[] = [];
	try {
		signal.throwIfAborted();
		for (;;) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			budget.bytes -= value.byteLength;
			if (budget.bytes < 0) throw tooLarge();
			const text = decoder.decode(value, { stream: true });
			let start = 0;
			for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
				pending.push(text.slice(start, end));
				start = end + 1;
				const line = pending.join("");
				pending = [];
				yield line.endsWith("\r") ? line.slice(0, -1) : line;
			}
			if (start < text.length) pending.push(text.slice(start));
		}
		if (pending.length > 0) yield pending.join("");
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
	}
}

export function tooLarge(): McpError {
	return new McpError(`answered with more than ${MAX_ANSWER_BYTES / 1024 / 1024} MiB`, { status: 502 });
}
