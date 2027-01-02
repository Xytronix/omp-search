/** Paid Treg searches: opt-in, separate from the free ones, and within the daily limit. */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { TREG_LEDGER_FILE, TREG_PAID_SEARCHES } from "../src/providers/treg-paid";
import { TREG_SEARCH_IDS, TREG_SEARCHES } from "../src/providers/treg";
import { answering, type Call, failure, hanging, isOffered, isolate, load, search } from "./helpers";

const { writeConfig } = isolate();
afterEach(() => {
	setSystemTime();
});

const TOKEN = "treg-token-fake";
const keys = { treg: TOKEN };
const HIT = { title: "Found", url: "https://example.com/found", snippet: "About it" };

const enable = (dailyUsd: number, callUsd = 0.01) => writeConfig(`tregPaid: { dailyUsd: ${dailyUsd}, callUsd: ${callUsd} }`);

/** Treg charging `micro` for each answer; `null` leaves the charge out. */
const charging = (micro: number | null, rows: unknown[] = [HIT]) =>
	answering(() =>
		Response.json({ output: { results: rows } }, { headers: micro === null ? {} : { "x-treg-cost-micro": `${micro}` } }),
	);

const refusing = (status: number, error: string) =>
	answering(() => Response.json({ detail: { error, message: `token ${TOKEN}` } }, { status, headers: { "x-treg-error": "1" } }));

const ceiling = ({ headers }: Call) => headers.get("x-treg-route-max-cost");

describe("switch", () => {
	it("is off by default", () => {
		expect([...load().engines.keys()].filter(id => id.startsWith("treg-paid"))).toEqual([]);
	});

	it.each([
		["tregPaid: {}", "dailyUsd"],
		["tregPaid: true", "must be an object"],
		["tregPaid: { dailyUsd: 0 }", "dailyUsd"],
		["tregPaid: { dailyUsd: .inf }", "dailyUsd"],
		['tregPaid: { dailyUsd: "5" }', "dailyUsd"],
		["tregPaid: { dailyUsd: 1, callUsd: 5 }", "callUsd"],
		["tregPaid: { dailyUsd: 1, perDay: 5 }", "perDay"],
	])("stays off and says why for %s", (yaml, reason) => {
		writeConfig(yaml);
		const { engines, errors } = load();
		expect(engines.has("treg-paid")).toBe(false);
		expect(errors.join("\n")).toContain(reason);
	});

	it("needs the token as well", async () => {
		enable(1);
		expect(await isOffered("treg-paid")).toBe(false);
		expect(await isOffered("treg-paid", keys)).toBe(true);
	});

	it("stops at the next search once the setting is removed", async () => {
		enable(1);
		const definition = load().engines.get("treg-paid")!;
		writeConfig("{}");
		const fetch = charging(0);
		const request = { query: "x", settings: {}, hasApiKey: true, apiKeys: new Set(["treg"]), timeoutMs: 1_000, fetch };
		const error = await failure(
			definition.search({ ...request, signal: AbortSignal.timeout(1_000), withApiKey: attempt => attempt(TOKEN) }),
		);
		expect(error.message).toContain("paid searches are off");
		expect(fetch.calls).toEqual([]);
	});

	it("cannot be combined, where its cost would not show", () => {
		writeConfig("tregPaid: { dailyUsd: 1 }\ncombine: { sources: [gdelt, treg-paid] }");
		const { engines, errors } = load();
		expect(engines.has("combined")).toBe(false);
		expect(errors.join("\n")).toContain('"treg-paid" cannot be combined');
	});

	it("keeps its names from MCP servers, even while off", () => {
		writeConfig("providers: { mcpSearch: { treg-paid-x: { url: 'https://a.example/mcp', tool: t } } }");
		expect(load().errors.join("\n")).toContain("treg-paid-x: id is taken");
	});
});

describe("calls", () => {
	it.each([...TREG_PAID_SEARCHES])("%s makes one paid call of the search %s makes free", async (paid, free) => {
		enable(1);
		const { endpoint, rows } = TREG_SEARCHES[free];
		const reply = [...rows].reverse().reduce<unknown>((value, key) => ({ [key]: value }), [HIT]);
		const fetch = answering(() => Response.json(reply, { headers: { "x-treg-cost-micro": "590" } }));
		const { sources, answer } = await search(paid, fetch, { keys });
		expect(sources.map(({ url }) => url)).toEqual([HIT.url]);
		expect(answer).toBe("Cost: $0.00059. Counted today: $0.00059 of $1.00.");
		expect(fetch.calls.map(({ url }) => url.href)).toEqual([`https://treg.to/call/${endpoint}`]);
		expect(ceiling(fetch.calls[0]!)).toBe("0.01");
	});

	it("leaves free searches free when paid ones are on", async () => {
		enable(1);
		for (const id of TREG_SEARCH_IDS) {
			const fetch = answering(({ url }) =>
				url.pathname.startsWith("/catalog/")
					? Response.json({ endpoint: { id: url.pathname.split("/").at(-1), method: "POST", daily_free: {} } })
					: Response.json({ detail: { error: "sponsored_refused" } }, { status: 429 }),
			);
			await failure(search(id, fetch, { keys }));
			const sent = fetch.calls.filter(({ url }) => url.pathname.startsWith("/call/"));
			expect(sent.map(({ url }) => url.pathname)).toEqual([`/call/${TREG_SEARCHES[id].endpoint}:free`]);
		}
	});

	it("shows the cost of a search that found nothing, or nothing in scope", async () => {
		enable(1);
		expect((await search("treg-paid", charging(890, []), { keys })).answer).toContain("No results. Cost: $0.00089.");
		const scoped = await search("treg-paid", charging(890), { keys, query: "bun site:other.example" });
		expect(scoped.sources).toEqual([]);
		expect(scoped.answer).toContain("No results matched `site:other.example`. Cost: $0.00089.");
	});

	it("says when the user's own key at Treg failed", async () => {
		enable(1);
		const fetch = answering(() =>
			Response.json(
				{ output: { results: [HIT] } },
				{ headers: { "x-treg-cost-micro": "590", "x-treg-served-via": "own-key-fallback" } },
			),
		);
		expect((await search("treg-paid", fetch, { keys })).answer).toContain("Your own key at Treg failed");
	});
});

describe("daily limit", () => {
	it("never offers Treg more than is left, and sends nothing once it is used up", async () => {
		enable(0.015);
		const fetch = charging(8_000);
		await search("treg-paid", fetch, { keys });
		await search("treg-paid-x", answering(call => (fetch.calls.push(call), Response.json(
			{ output: { posts: [HIT] } }, { headers: { "x-treg-cost-micro": "7000" } }))), { keys });
		expect(fetch.calls.map(ceiling)).toEqual(["0.01", "0.007"]);
		const error = await failure(search("treg-paid", fetch, { keys }));
		expect(error.status).toBe(429);
		expect(error.message).toContain("today's limit of $0.015 is reached");
		expect(fetch.calls).toHaveLength(2);
	});

	it("holds for searches running at the same time", async () => {
		enable(0.03);
		const fetch = charging(10_000);
		const runs = await Promise.allSettled(Array.from({ length: 8 }, () => search("treg-paid", fetch, { keys })));
		expect(runs.filter(({ status }) => status === "fulfilled")).toHaveLength(3);
		expect(fetch.calls).toHaveLength(3);
	});

	it("holds across omp processes", async () => {
		enable(0.05);
		const script = `
			import { setAgentDir } from "@oh-my-pi/pi-utils";
			import { reserveTregSpend } from "../src/providers/treg-paid";
			setAgentDir(${JSON.stringify(getAgentDir())});
			let won = 0;
			for (let n = 0; n < 5; n++) if (reserveTregSpend({ daily: 50_000, call: 10_000 })) won++;
			console.log(won);`;
		const counts = await Promise.all(
			Array.from({ length: 4 }, async () => {
				const child = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, stdout: "pipe", stderr: "inherit" });
				return Number(await new Response(child.stdout).text());
			}),
		);
		expect(counts.reduce((sum, count) => sum + count, 0)).toBe(5);
	});

	it("starts again the next UTC day", async () => {
		enable(0.01);
		setSystemTime(new Date("2027-03-01T23:59:00Z"));
		await search("treg-paid", charging(10_000), { keys });
		expect((await failure(search("treg-paid", charging(10_000), { keys }))).status).toBe(429);
		setSystemTime(new Date("2027-03-02T00:01:00Z"));
		expect((await search("treg-paid", charging(10_000), { keys })).sources).toHaveLength(1);
	});

	it.each([
		["no charge is reported", () => charging(null)],
		["the connection is lost", () => answering(() => Promise.reject(new Error("socket closed")))],
		["the search is still running", () =>
			answering(() => Response.json({ _treg: { outcome: "pending" } }, { status: 202, headers: { "x-treg-cost-micro": "1" } }))],
		["the search times out", () => hanging],
	])("keeps the highest price counted when %s", async (_name, reply) => {
		enable(0.01);
		await search("treg-paid", reply(), { keys, timeoutMs: 200 }).catch(() => {});
		const fetch = charging(1);
		expect((await failure(search("treg-paid", fetch, { keys }))).message).toContain("limit of $0.01 is reached");
		expect(fetch.calls).toEqual([]);
	});

	it.each([
		[402, "route_max_cost", 402, "can cost more than"],
		[402, "insufficient_balance", 402, "balance"],
		[403, "funds_required", 402, "balance"],
		[429, "member_spend_cap_reached", 429, "set for you at Treg"],
		[401, "unauthorized", 401, "refused the token"],
		[403, "own_key_required", 502, "own_key_required"],
	])("counts nothing for Treg's refusal %d %s and does not repeat it", async (status, code, expected, text) => {
		enable(0.01);
		const fetch = refusing(status, code);
		const error = await failure(search("treg-paid", fetch, { keys }));
		expect(error.status).toBe(expected);
		expect(error.message).toContain(text);
		expect(error.message).toContain("Cost: $0.00.");
		expect(error.message).not.toContain(TOKEN);
		expect(fetch.calls).toHaveLength(1);
		expect(ceiling((await search("treg-paid", charging(1), { keys }), fetch.calls[0]!))).toBe("0.01");
	});

	it("shows and counts the cost of an unusable answer", async () => {
		enable(0.01);
		const fetch = answering(() => Response.json({ output: {} }, { headers: { "x-treg-cost-micro": "4000" } }));
		expect((await failure(search("treg-paid", fetch, { keys }))).message).toContain("Cost: $0.004.");
		const next = charging(1);
		await search("treg-paid", next, { keys });
		expect(ceiling(next.calls[0]!)).toBe("0.006");
	});

	it("sends nothing when the spending record cannot be used", async () => {
		enable(1);
		fs.writeFileSync(path.join(getAgentDir(), TREG_LEDGER_FILE), "not a database, and longer than a header".repeat(50));
		const fetch = charging(1);
		expect((await failure(search("treg-paid", fetch, { keys }))).message).toContain("nothing was sent");
		expect(fetch.calls).toEqual([]);
	});
});
