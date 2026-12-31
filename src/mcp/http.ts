/**
 * MCP over streamable HTTP: every message is a POST, answered with JSON or with
 * an event stream. Redirects are refused, because following one would hand the
 * query and the configured headers to an address the user did not name.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { readBoundedBody } from "@oh-my-pi/pi-utils";
import type { FetchImpl } from "../search/types";
import {
	cancelNotification,
	limitedReplies,
	MAX_ANSWER_BYTES,
	McpError,
	type McpTransport,
	parseJson,
	readLines,
	receive,
	type RpcRequest,
	type RpcResult,
	rpcError,
	tooLarge,
} from "./wire";

const MAX_ERROR_BYTES = 8 * 1024;
/** Longest the farewell to a server may take. */
const CLOSE_TIMEOUT_MS = 1_000;
/** Pause before a closed event stream is resumed, when the server names none, and the shortest one. */
const DEFAULT_RESUME_MS = 1_000;
const MIN_RESUME_MS = 100;

const SESSION_ID = /^[\x21-\x7e]{1,1024}$/;
const EVENT_ID = /^[\x20-\x7e]{1,1024}$/;

interface ServerEvent {
	data: string;
	id?: string;
	retry?: number;
}

function discard(response: Response): void {
	void response.body?.cancel().catch(() => {});
}

function isEventStream(response: Response): boolean {
	return /^\s*text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
}

async function* serverEvents(
	response: Response,
	budget: { bytes: number },
	signal: AbortSignal,
): AsyncGenerator<ServerEvent, void, undefined> {
	if (!response.body) return;
	let data: string[] = [];
	let type = "";
	let id: string | undefined;
	let retry: number | undefined;
	const event = (): ServerEvent => ({ data: type === "" || type === "message" ? data.join("\n") : "", id, retry });
	for await (const line of readLines(response.body, budget, signal)) {
		if (line === "") {
			yield event();
			data = [];
			type = "";
			id = undefined;
			retry = undefined;
			continue;
		}
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(line[colon + 1] === " " ? colon + 2 : colon + 1);
		if (field === "data") data.push(value);
		else if (field === "event") type = value;
		else if (field === "id" && EVENT_ID.test(value)) id = value;
		else if (field === "retry" && /^\d{1,9}$/.test(value)) retry = Number(value);
	}
	// Some servers close the stream without the blank line that ends an event.
	if (data.length > 0) yield event();
}

export interface HttpTransportOptions {
	url: string;
	headers: Readonly<Record<string, string>>;
	fetch: FetchImpl;
	signal: AbortSignal;
	/** Told the session id, which must not show up in messages. */
	keep(secret: string): void;
}

export class HttpTransport implements McpTransport {
	version?: string;
	#session?: string;
	readonly #options: HttpTransportOptions;
	readonly #reply = limitedReplies(answer => void this.notify(answer).catch(() => {}));

	constructor(options: HttpTransportOptions) {
		this.#options = options;
	}

	async #fetch(
		method: "POST" | "GET" | "DELETE",
		init: { body?: object; headers?: Readonly<Record<string, string>>; signal?: AbortSignal } = {},
	): Promise<Response> {
		const headers = new Headers(this.#options.headers);
		headers.set("Accept", method === "GET" ? "text/event-stream" : "application/json, text/event-stream");
		if (init.body) headers.set("Content-Type", "application/json");
		if (this.version) headers.set("MCP-Protocol-Version", this.version);
		if (this.#session) headers.set("Mcp-Session-Id", this.#session);
		for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
		const response = await this.#options.fetch(this.#options.url, {
			method,
			headers,
			body: init.body && JSON.stringify(init.body),
			redirect: "manual",
			signal: init.signal ?? this.#options.signal,
		});
		if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
			discard(response);
			throw new McpError("answered with a redirect, which is not followed; configure the final address", {
				status: 502,
			});
		}
		return response;
	}

	async #failure(response: Response): Promise<McpError> {
		const { status } = response;
		const read = await readBoundedBody(response, MAX_ERROR_BYTES, { signal: this.#options.signal });
		const body = read ? new TextDecoder().decode(read.bytes) : "";
		const reported = rpcError(parseJson(body), status);
		return new McpError(`answered HTTP ${status}`, {
			...reported?.info,
			status,
			body,
			// 404 to a request with a session id means that the session has ended.
			retry: status === 404 && this.#session !== undefined,
		});
	}

	async request(id: number, message: RpcRequest, headers?: Readonly<Record<string, string>>): Promise<RpcResult> {
		const response = await this.#fetch("POST", { body: message, headers });
		if (!response.ok) throw await this.#failure(response);
		if (message.method === "initialize") {
			const session = response.headers.get("mcp-session-id");
			if (session !== null) {
				if (!SESSION_ID.test(session)) {
					discard(response);
					throw new McpError("sent an invalid session id", { status: 502 });
				}
				this.#session = session;
				this.#options.keep(session);
			}
		}
		if (isEventStream(response)) return this.#readStream(response, id);

		const body = await readBoundedBody(response, MAX_ANSWER_BYTES, { signal: this.#options.signal });
		if (body?.truncated) throw tooLarge();
		const payload = body ? parseJson(new TextDecoder().decode(body.bytes)) : undefined;
		if (payload === undefined) throw new McpError("answered with something other than JSON", { status: 502 });
		const result = receive(payload, id, this.#reply);
		if (!result) throw new McpError("did not answer the request", { status: 502 });
		return result;
	}

	/** Reads events until the answer; a stream the server closed early is resumed after its last event. */
	async #readStream(first: Response, id: number): Promise<RpcResult> {
		const { signal } = this.#options;
		const budget = { bytes: MAX_ANSWER_BYTES };
		let lastEvent: string | undefined;
		let pause = DEFAULT_RESUME_MS;
		for (let response = first; ; ) {
			for await (const event of serverEvents(response, budget, signal)) {
				lastEvent = event.id ?? lastEvent;
				pause = event.retry ?? pause;
				const result = event.data ? receive(parseJson(event.data), id, this.#reply) : undefined;
				if (result) return result;
			}
			if (lastEvent === undefined) throw new McpError("closed the stream before answering", { status: 502 });
			await sleep(Math.max(MIN_RESUME_MS, pause), undefined, { signal });
			response = await this.#fetch("GET", { headers: { "Last-Event-ID": lastEvent } });
			if (!response.ok) throw await this.#failure(response);
			if (!isEventStream(response)) {
				discard(response);
				throw new McpError("did not resume its event stream", { status: 502 });
			}
		}
	}

	async notify(message: object): Promise<void> {
		const response = await this.#fetch("POST", { body: message });
		if (!response.ok) throw await this.#failure(response);
		discard(response);
	}

	async close(cancelled?: number): Promise<void> {
		// Without a session there is nothing to address: the dropped connection says it all.
		if (!this.#session) return;
		const signal = AbortSignal.timeout(CLOSE_TIMEOUT_MS);
		try {
			if (cancelled !== undefined) {
				discard(await this.#fetch("POST", { body: cancelNotification(cancelled), signal }));
			}
		} catch {
			// The session is ended either way.
		}
		try {
			discard(await this.#fetch("DELETE", { signal }));
		} catch {
			// The server lets the session expire.
		}
	}
}
