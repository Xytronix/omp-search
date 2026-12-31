/** Environment value of `name`; inherited members of `Bun.env` (`constructor`, ...) count as unset. */
function lookup(name: string): string | undefined {
	const value = Bun.env[name];
	return typeof value === "string" ? value : undefined;
}

/**
 * Expands `${VAR}` and `${VAR:-default}` as omp does in `mcp.json`: the default
 * applies when the variable is unset or empty, and an unset `${VAR}` stays literal.
 */
function expandEnvVars(value: string): string {
	return value.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (literal, name: string, fallback?: string) => {
		const found = lookup(name);
		if (found !== undefined && (fallback === undefined || found !== "")) return found;
		return fallback ?? literal;
	});
}

/** Expands environment variables in every string of a JSON value. */
export function expandEnvVarsDeep<T>(value: T): T {
	if (typeof value === "string") return expandEnvVars(value) as T;
	if (Array.isArray(value)) return value.map(expandEnvVarsDeep) as T;
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expandEnvVarsDeep(entry)])) as T;
	}
	return value;
}
