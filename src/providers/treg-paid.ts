/**
 * The Treg searches as paid calls, under names of their own (`treg-paid`,
 * `treg-paid-news`, …), so a free search never turns into a paid one.
 *
 * They exist only when the user's own config sets `tregPaid.dailyUsd`. Each
 * call reserves its price ceiling in a ledger every omp on this machine shares
 * before it is sent, and Treg refuses a call above that ceiling. The ceiling is
 * then replaced by the charge Treg reports; it stays counted when the charge is
 * not known, since a lost call may have been paid.
 */
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { getAgentDir, isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import { userConfigValue } from "../config";
import { applyQueryConstraints, scopeConstraints } from "../search/query";
import { SEARCH_LABELS, type SearchParams, SearchProviderError, type SearchResponse } from "../search/types";
import { readLimitedText, withHardTimeout } from "../search/utils";
import { asRecord } from "../search/values";
import {
	buildTregRequest,
	MAX_BODY_BYTES,
	TREG_SEARCH_IDS,
	TREG_SEARCHES,
	TREG_URL,
	type TregSearchId,
	tregErrorCode,
	tregRows,
	tregSources,
} from "./treg";

const SETTING = "tregPaid";
const MICRO = 1_000_000;
export const TREG_LEDGER_FILE = "omp-search-treg-spend.db";

/** Amounts in USD: default, smallest and largest value. */
const AMOUNTS = {
	dailyUsd: [undefined, 0.001, 100],
	callUsd: [0.01, 0.0001, 1],
} as const;

/** Limits in millionths of a dollar, the unit Treg charges in. */
export interface TregPaidConfig {
	daily: number;
	call: number;
}

/** Reads the setting; without it, or with a faulty one described in `problems`, paid searches are off. */
export function parseTregPaidConfig(raw: unknown, problems: string[]): TregPaidConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (!isRecord(raw)) {
		problems.push(`${SETTING} must be an object`);
		return undefined;
	}
	const before = problems.length;
	const known = Object.keys(AMOUNTS);
	for (const key of Object.keys(raw)) {
		if (!known.includes(key)) problems.push(`${SETTING}.${key} is not a known key (${known.join(", ")})`);
	}
	const read = (name: keyof typeof AMOUNTS): number => {
		const [fallback, min, max] = AMOUNTS[name];
		const value = raw[name] ?? fallback;
		if (typeof value === "number" && value >= min && value <= max) return Math.floor(value * MICRO + 1e-6);
		problems.push(`${SETTING}.${name} must be an amount in USD from ${min} to ${max}`);
		return 0;
	};
	const config = { daily: read("dailyUsd"), call: read("callUsd") };
	return problems.length > before ? undefined : config;
}

export function readTregPaidConfig(problems: string[] = []): TregPaidConfig | undefined {
	return parseTregPaidConfig(userConfigValue(SETTING), problems);
}

export type TregPaidId = `treg-paid${string}`;

/** `treg-paid` for `treg`, `treg-paid-x` for `treg-x`. */
export const TREG_PAID_SEARCHES: ReadonlyMap<TregPaidId, TregSearchId> = new Map(
	TREG_SEARCH_IDS.map(id => [`treg-paid${id.slice("treg".length)}`, id]),
);

export const tregPaidLabel = (id: TregSearchId): string => `${SEARCH_LABELS[id]}, paid`;

// --------------------------------------------------------------------------
// Ledger
// --------------------------------------------------------------------------

function withLedger<T>(run: (db: Database) => T): T {
	const db = new Database(path.join(getAgentDir(), TREG_LEDGER_FILE), { create: true });
	try {
		db.run("PRAGMA busy_timeout = 2000");
		db.run("CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, day TEXT NOT NULL, micro INTEGER NOT NULL)");
		return run(db);
	} finally {
		db.close();
	}
}

function spentOn(db: Database, day: string): number {
	return db.query<{ total: number }, [string]>("SELECT COALESCE(SUM(micro), 0) AS total FROM calls WHERE day = ?").get(day)!
		.total;
}

interface Reservation {
	id: string;
	/** UTC day the call counts towards. */
	day: string;
	ceiling: number;
}

/** Sets aside up to `call` of what is left of today's limit; `undefined` when nothing is left. */
export function reserveTregSpend({ daily, call }: TregPaidConfig): Reservation | undefined {
	return withLedger(db =>
		// Immediate: two omps must not both read the same remainder.
		db
			.transaction(() => {
				const day = new Date().toISOString().slice(0, 10);
				const ceiling = Math.min(call, daily - spentOn(db, day));
				if (ceiling <= 0) return undefined;
				const id = crypto.randomUUID();
				db.run("INSERT INTO calls (id, day, micro) VALUES (?, ?, ?)", [id, day, ceiling]);
				return { id, day, ceiling };
			})
			.immediate(),
	);
}

/** Replaces the reserved amount by the charge and returns the day's total. */
function settle({ id, day }: Reservation, micro: number): number {
	return withLedger(db => {
		db.run("UPDATE calls SET micro = ? WHERE id = ?", [micro, id]);
		return spentOn(db, day);
	});
}

// --------------------------------------------------------------------------
// Search
// --------------------------------------------------------------------------

/** Plain decimal dollars, to the millionth. */
const usd = (micro: number): string => (micro / MICRO).toFixed(6).replace(/(\.\d\d\d*?)0+$/, "$1");

/** What the call is known to have cost, in millionths of a dollar. */
function reportedCharge(response: Response): number | undefined {
	// Still running: the header holds what Treg set aside, not the charge.
	if (response.status === 202) return undefined;
	const cost = response.headers.get("x-treg-cost-micro");
	if (cost !== null && /^\d{1,12}$/.test(cost)) return Number(cost);
	// Treg's own refusals cost nothing.
	return cost === null && response.status >= 400 && response.headers.get("x-treg-error") === "1" ? 0 : undefined;
}

function refusalText(status: number, code: string | undefined, ceiling: number, config: TregPaidConfig): [string, number] {
	switch (code) {
		case "route_max_cost":
			return [
				ceiling < config.call
					? `the search can cost more than the $${usd(ceiling)} left of today's limit`
					: `the search can cost more than $${usd(ceiling)}; ask for fewer results or raise ${SETTING}.callUsd`,
				402,
			];
		case "insufficient_balance":
		case "funds_required":
			return ["your Treg balance does not cover the search", 402];
		case "member_spend_cap_reached":
			return ["the daily spending limit set for you at Treg is reached", 429];
	}
	if (status === 401) return ["Treg refused the token", 401];
	// Not 403: omp would take that for a bad key and send the search again.
	return [`Treg error (${status})${code ? `: ${code}` : ""}`, status >= 400 && status !== 403 ? status : 502];
}

/** Runs one of {@link TREG_PAID_SEARCHES} as a single paid call; it is never repeated. */
export async function searchTregPaid(provider: TregPaidId, params: SearchParams, token: string): Promise<SearchResponse> {
	const id = TREG_PAID_SEARCHES.get(provider)!;
	const label = tregPaidLabel(id);
	const fail = (message: string, status: number) => new SearchProviderError(provider, `${label}: ${message}`, status);
	// Read again for each search, so that a lowered limit holds at once.
	const config = readTregPaidConfig();
	if (!config) throw fail(`paid searches are off; set ${SETTING}.dailyUsd in your config.yml`, 402);

	const request = buildTregRequest(provider, id, params);
	const signal = withHardTimeout(params.signal, params.timeoutMs);
	signal.throwIfAborted();
	let reservation: Reservation | undefined;
	try {
		reservation = reserveTregSpend(config);
	} catch {
		throw fail("the record of today's spending cannot be used; nothing was sent", 503);
	}
	if (!reservation) {
		throw fail(`today's limit of $${usd(config.daily)} is reached; it starts again at 00:00 UTC. Nothing was sent`, 429);
	}
	const { ceiling } = reservation;
	const unknownCost = `Cost: not known, counted as $${usd(ceiling)}.`;

	let response: Response;
	try {
		response = await (params.fetch ?? fetch)(`${TREG_URL}/call/${request.search.endpoint}`, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				"X-Treg-Token": token,
				"X-Treg-Route-Max-Cost": usd(ceiling),
				// A connection repeated below this code must not be charged twice.
				"Idempotency-Key": reservation.id,
			},
			body: JSON.stringify(request.body),
			// The token goes to this address only.
			redirect: "manual",
			signal,
		});
	} catch (error) {
		signal.throwIfAborted();
		throw fail(`${error instanceof Error ? error.message : String(error)}. ${unknownCost}`, 503);
	}

	// Settled before the body is read: the charge stands even if the answer is lost.
	const charge = reportedCharge(response);
	let cost = charge === undefined ? unknownCost : `Cost: $${usd(charge)}.`;
	try {
		const total = settle(reservation, charge ?? ceiling);
		cost += ` Counted today: $${usd(total)} of $${usd(config.daily)}.`;
	} catch {
		cost += ` It could not be recorded, so $${usd(ceiling)} stays counted today.`;
	}
	if (response.headers.get("x-treg-served-via") === "own-key-fallback") {
		cost += " Your own key at Treg failed, so Treg's was used and charged.";
	}

	try {
		const data = asRecord(tryParseJson(await readLimitedText(response, provider, MAX_BODY_BYTES)));
		if (response.status === 202) throw fail("the search is still running at Treg and may be charged; do not repeat it", 504);
		if (response.status !== 200) {
			throw fail(...refusalText(response.status, tregErrorCode(asRecord(data?.detail) ?? data), ceiling, config));
		}
		const found = tregSources(provider, label, request, tregRows(provider, label, request, data));
		// omp drops results outside `site:` and the like together with the answer, and the cost with it.
		const { sources } = applyQueryConstraints(found, request.parsed);
		const scope = found.length > 0 && sources.length === 0 ? ` matched \`${scopeConstraints(request.parsed)?.label}\`` : "";
		return { provider, answer: sources.length > 0 ? cost : `No results${scope}. ${cost}`, sources };
	} catch (error) {
		signal.throwIfAborted();
		if (!(error instanceof SearchProviderError)) throw fail(`the answer could not be read. ${cost}`, 502);
		throw new SearchProviderError(provider, `${error.message}. ${cost}`, error.status);
	}
}
