/**
 * MCP over the standard streams of a local server, one JSON message per line.
 *
 * The server runs for one search. It is started without a shell, in the user's
 * home directory rather than the project's (launchers such as `npx` read
 * configuration from where they run), and sees only the few variables a program
 * needs to run plus the ones mapped to it. Its stderr is dropped: it could hold
 * anything, secrets included.
 */
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
} from "./wire";

const WINDOWS = process.platform === "win32";

/** Variables a program needs to find its files, its user and its helpers. */
const BASE_VARIABLES = WINDOWS
	? [
			"APPDATA",
			"COMSPEC",
			"HOMEDRIVE",
			"HOMEPATH",
			"LOCALAPPDATA",
			"PATHEXT",
			"PROCESSOR_ARCHITECTURE",
			"PROGRAMFILES",
			"SYSTEMDRIVE",
			"SYSTEMROOT",
			"TEMP",
			"TMP",
			"USERNAME",
			"USERPROFILE",
		]
	: ["HOME", "LANG", "LOGNAME", "TMPDIR", "USER"];

/** Time a server gets to exit by itself, and then after it was asked to terminate. */
const EXIT_GRACE_MS = 500;

/** Absolute entries of `PATH`; a relative one would search the project omp was started in. */
function searchPath(): string {
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.filter(entry => path.isAbsolute(entry))
		.join(path.delimiter);
}

/** Full path of the program a command starts with, or `undefined` when it is not installed. */
export function findProgram(name: string): string | undefined {
	return Bun.which(name, { PATH: searchPath() }) ?? undefined;
}

function childEnv(mapped: Readonly<Record<string, string>>): Record<string, string> {
	const env: Record<string, string> = { PATH: searchPath() };
	for (const name of BASE_VARIABLES) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return Object.assign(env, mapped);
}

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">;

/** Signals the server and what it started: launchers run the real server as their child. */
function signalTree(child: Child, signal: "SIGTERM" | "SIGKILL"): void {
	try {
		if (WINDOWS) child.kill(signal);
		else process.kill(-child.pid, signal);
	} catch {
		// Already gone.
	}
}

/** Servers still running; none outlives omp. */
const running = new Set<Child>();
let exitHooked = false;

function track(child: Child): void {
	running.add(child);
	if (exitHooked) return;
	exitHooked = true;
	process.on("exit", () => {
		for (const each of running) signalTree(each, "SIGKILL");
	});
}

export interface StdioTransportOptions {
	command: readonly [string, ...string[]];
	/** Variables of the server's process besides the basic ones. */
	env: Readonly<Record<string, string>>;
	signal: AbortSignal;
}

export class StdioTransport implements McpTransport {
	version?: string;
	readonly #child: Child;
	readonly #lines: AsyncGenerator<string, void, undefined>;
	readonly #reply = limitedReplies(answer => this.#write(answer));

	constructor({ command: [name, ...args], env, signal }: StdioTransportOptions) {
		signal.throwIfAborted();
		const program = findProgram(name);
		if (!program) throw new McpError("cannot be started: its command was not found", { status: 503 });
		try {
			this.#child = Bun.spawn([program, ...args], {
				cwd: os.homedir(),
				env: childEnv(env),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				// Its own process group, so that signalTree reaches all of it.
				detached: !WINDOWS,
				windowsHide: true,
			});
		} catch {
			throw new McpError("cannot be started: its command failed to run", { status: 503 });
		}
		track(this.#child);
		this.#lines = readLines(this.#child.stdout, { bytes: MAX_ANSWER_BYTES }, signal);
	}

	/** A write to a server that is gone is not an error here: reading its answer reports the exit. */
	#write(message: object): void {
		try {
			void Promise.resolve(this.#child.stdin.write(`${JSON.stringify(message)}\n`)).catch(() => {});
			void Promise.resolve(this.#child.stdin.flush()).catch(() => {});
		} catch {
			// See above.
		}
	}

	async request(id: number, message: RpcRequest): Promise<RpcResult> {
		this.#write(message);
		for (;;) {
			const { done, value } = await this.#lines.next();
			if (done) throw await this.#ended();
			// Some servers log to stdout; what is not JSON is passed over.
			const result = receive(parseJson(value), id, this.#reply);
			if (result) return result;
		}
	}

	async #ended(): Promise<McpError> {
		await Promise.race([this.#child.exited, sleep(EXIT_GRACE_MS, undefined, { ref: false })]);
		const { exitCode } = this.#child;
		return new McpError(
			exitCode === null
				? "closed its output before answering"
				: `exited with code ${exitCode} before answering; run its command in a terminal to see why`,
			{ status: 502 },
		);
	}

	async notify(message: object): Promise<void> {
		this.#write(message);
	}

	/** Returns at once; the server's exit is seen to in the background. */
	async close(cancelled?: number): Promise<void> {
		if (cancelled !== undefined) this.#write(cancelNotification(cancelled));
		try {
			void Promise.resolve(this.#child.stdin.end()).catch(() => {});
		} catch {
			// Already closed.
		}
		void this.#lines.return().catch(() => {});
		void this.#reap();
	}

	async #reap(): Promise<void> {
		const child = this.#child;
		child.unref();
		const grace = () => Promise.race([child.exited, sleep(EXIT_GRACE_MS, undefined, { ref: false })]);
		await grace();
		signalTree(child, "SIGTERM");
		await grace();
		signalTree(child, "SIGKILL");
		running.delete(child);
	}
}
