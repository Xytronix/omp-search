/**
 * A compiled omp binary serves an extension only the host modules in its
 * bundled module map, so an import outside it fails to load there even when it
 * resolves from source. The fixture lists that map's entries for the packages
 * this extension uses, as published for omp 19.8.4.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const bundled = new Set(
	fs.readFileSync(path.join(import.meta.dir, "fixtures/omp-19.8.4-bundled-modules.txt"), "utf8").split("\n"),
);
/** Loaded only when omp runs from source; see `src/host-root.ts`. */
const SOURCE_ONLY = "@oh-my-pi/pi-ai/auth-retry";

it("imports only modules a compiled omp serves", () => {
	const transpiler = new Bun.Transpiler({ loader: "ts" });
	const src = path.join(import.meta.dir, "../src");
	const imports = fs
		.readdirSync(src, { recursive: true, encoding: "utf8" })
		.filter(file => file.endsWith(".ts"))
		.flatMap(file => transpiler.scanImports(fs.readFileSync(path.join(src, file), "utf8")))
		.map(entry => entry.path)
		.filter(specifier => specifier.startsWith("@oh-my-pi/"));
	expect(imports.length).toBeGreaterThan(0);
	expect(imports.filter(specifier => !bundled.has(specifier) && specifier !== SOURCE_ONLY)).toEqual([]);
});
