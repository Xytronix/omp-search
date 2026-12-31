/**
 * omp-search: web search providers for omp.
 *
 * An omp without the `registerSearchProvider` extension API gets one message
 * naming the version it needs, and nothing is registered. The implementation is
 * imported only after that check, so such an omp never evaluates it.
 */
import { VERSION } from "@oh-my-pi/pi-utils";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { SearchHost } from "./hook";

const NEEDS =
	"omp-search needs an omp with the registerSearchProvider extension API (version 19.9.1-xy.1 of Xytronix/oh-my-pi-upstream, or newer)";

/** Set once the message was given: every session and subagent of a process loads the extension again. */
const REPORTED = Symbol.for("omp-search.unsupported-host-reported");

function reportUnsupportedHost(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		const shared = globalThis as { [REPORTED]?: true };
		if (shared[REPORTED]) return;
		shared[REPORTED] = true;
		const message = `${NEEDS}. This omp is ${VERSION} without it, so no search providers were added.`;
		if (ctx.hasUI) ctx.ui.notify(message, "warning");
		else pi.logger.warn(message);
	});
}

export default async function searchExtension(pi: ExtensionAPI): Promise<void> {
	if (typeof (pi as Partial<SearchHost>).registerSearchProvider !== "function") {
		reportUnsupportedHost(pi);
		return;
	}
	const { registerProviders } = await import("./register");
	registerProviders(pi as unknown as SearchHost);
}
