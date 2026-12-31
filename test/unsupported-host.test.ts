import { expect, it } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import searchExtension from "../src/index";

it("registers nothing on an omp without the hook and says once what it needs", async () => {
	const messages: string[] = [];
	const registered: string[] = [];
	type Handler = (event: object, ctx: object) => void;
	const session = async (hasUI: boolean) => {
		const handlers: Handler[] = [];
		await searchExtension({
			on: (_event: string, handler: Handler) => handlers.push(handler),
			registerProvider: (name: string) => registered.push(name),
			logger: { warn: (message: string) => messages.push(message) },
		} as unknown as ExtensionAPI);
		for (const handler of handlers) handler({}, { hasUI, ui: { notify: (text: string) => messages.push(text) } });
	};
	await session(true);
	await session(true);
	await session(false);
	expect(registered).toEqual([]);
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("19.9.1-xy.1");
});
