/**
 * Read search settings only from the user's config file. A project must not
 * be able to add gateway engines or change what is sent to third parties.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

let cached: { file: string; content: string; config: unknown } | undefined;

function userConfig(): unknown {
	for (const name of ["config.yml", "config.yaml"]) {
		const file = path.join(getAgentDir(), name);
		let content: string;
		try {
			content = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (cached?.file === file && cached.content === content) return cached.config;
		let config: unknown;
		try {
			config = YAML.parse(content);
		} catch {
			// omp reports a broken config file itself.
		}
		cached = { file, content, config };
		return config;
	}
	return undefined;
}

/** Value at a dotted path (`papers.sources`) of the user's `config.yml`. */
export function userConfigValue(id: string): unknown {
	let value = userConfig();
	for (const segment of id.split(".")) {
		if (!isRecord(value)) return undefined;
		value = value[segment];
	}
	return value;
}
