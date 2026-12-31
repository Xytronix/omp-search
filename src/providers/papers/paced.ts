import { untilAborted } from "@oh-my-pi/pi-utils";
import { waitForPaperSlot } from "./http";
import type { SourceContext } from "./types";

const active = new Map<string, Promise<void>>();

/** Serialize each pool's HTTP attempts, including retries, without charging cancelled searches. */
export function paced(context: SourceContext, pool: string, intervalMs: number): SourceContext {
	return {
		...context,
		async fetch(input, init) {
			const previous = active.get(pool) ?? Promise.resolve();
			const turn = Promise.withResolvers<void>();
			const pending = previous.then(() => turn.promise);
			active.set(pool, pending);
			try {
				await untilAborted(context.signal, previous);
				await waitForPaperSlot(pool, intervalMs, context.signal);
				return await context.fetch(input, { ...init, redirect: "error" });
			} finally {
				turn.resolve();
				void pending.then(() => {
					if (active.get(pool) === pending) active.delete(pool);
				});
			}
		},
	};
}
