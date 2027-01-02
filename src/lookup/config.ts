/**
 * `providers.structuredLookup` of the user's `config.yml`: `true`, or a mapping
 * that names OpenStreetMap servers. Read from that file alone, so a project can
 * neither turn the tool on nor choose where lookups go.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { userConfigValue } from "../config";
import type { LookupConfig } from "./types";

const SETTING = "providers.structuredLookup";
const SERVERS = ["nominatimUrl", "overpassUrl"] as const;

/** The server address without a trailing slash, or `undefined` when it is unusable. */
function serverUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || !URL.canParse(value)) return undefined;
	const url = new URL(value);
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.username || url.password || url.search || url.hash) return undefined;
	return url.href.replace(/\/+$/, "");
}

/** The user's lookup configuration, `undefined` while the tool is off, and what is wrong with it. */
export function readLookupConfig(): { config?: LookupConfig; problems: string[] } {
	const value = userConfigValue(SETTING);
	if (value === undefined || value === null || value === false) return { problems: [] };
	if (value === true) return { config: {}, problems: [] };
	if (!isRecord(value)) return { problems: [`${SETTING} must be true or a mapping`] };

	const config: LookupConfig = {};
	const problems = Object.keys(value)
		.filter(name => !(SERVERS as readonly string[]).includes(name))
		.map(name => `${SETTING}.${name} is not a setting; use ${SERVERS.join(" or ")}`);
	for (const name of SERVERS) {
		if (value[name] === undefined) continue;
		config[name] = serverUrl(value[name]);
		if (!config[name]) {
			problems.push(`${SETTING}.${name} must be an http or https address without credentials, query or fragment`);
		}
	}
	return { config, problems };
}
