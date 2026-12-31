/** Preloaded into omp by the end-to-end test: every outside request goes to the test's own server instead. */
const target = process.env.FAKE_NETWORK_URL!;
const realFetch = globalThis.fetch;

globalThis.fetch = Object.assign(
	(input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.origin === new URL(target).origin) return realFetch(input, init);
		return realFetch(`${target}/${url.host}${url.pathname}${url.search}`, input instanceof Request ? input : init);
	},
	{ preconnect: () => {} },
);
