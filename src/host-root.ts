/**
 * `withAuth` of `@oh-my-pi/pi-ai`. A compiled omp serves it only from the
 * package root; an omp run from source may fail to load that root and serves the
 * defining module instead.
 */
async function load(): Promise<typeof import("@oh-my-pi/pi-ai/auth-retry").withAuth> {
	try {
		return (await import("@oh-my-pi/pi-ai")).withAuth;
	} catch (rootError) {
		try {
			return (await import("@oh-my-pi/pi-ai/auth-retry")).withAuth;
		} catch {
			throw rootError;
		}
	}
}

export const withAuth = await load();
