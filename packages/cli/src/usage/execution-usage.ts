/**
 * Usage an adapter without hooks (Codex) reports through `execution_event`
 * (ITEM-93). Counts only; validated here for the service, the CLI and MCP.
 */
export interface ExecutionUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	cacheCreationTokens?: number;
	model?: string;
}

const COUNT_FIELDS = [
	"inputTokens",
	"outputTokens",
	"cacheReadTokens",
	"cacheCreationTokens",
] as const;

/** Returns the usage normalized, or an error message naming the offending field. */
export function validateExecutionUsage(
	value: unknown,
): { usage: ExecutionUsage } | { error: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return { error: "usage must be an object with inputTokens and outputTokens." };
	const raw = value as Record<string, unknown>;
	const usage: Record<string, unknown> = {};
	for (const field of COUNT_FIELDS) {
		const count = raw[field];
		if (count === undefined) {
			if (field === "inputTokens" || field === "outputTokens")
				return { error: `usage.${field} is required.` };
			continue;
		}
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			return { error: `usage.${field} must be a non-negative integer.` };
		usage[field] = count;
	}
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string" || raw.model.length > 200)
			return { error: "usage.model must be a short string." };
		usage.model = raw.model;
	}
	return { usage: usage as unknown as ExecutionUsage };
}
