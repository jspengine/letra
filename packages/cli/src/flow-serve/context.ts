import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildActivityContext } from "../activity-context/index.js";

export function resolveRequestedActivity(
	value: string | null,
): "design" | "implement" | "review" | "diagnose" | "gate" {
	return value === "design" ||
		value === "implement" ||
		value === "review" ||
		value === "diagnose" ||
		value === "gate"
		? value
		: "implement";
}

export function buildRequestedActivityContext(workspaceRoot: string, activityParam: string | null, runId?: string | null, executorId?: string | null, itemId?: string | null) {
	return buildActivityContext({
		activity: resolveRequestedActivity(activityParam),
		workspaceRoot,
		runId: runId ?? undefined,
		executorId: executorId ?? undefined,
		itemId: itemId ?? undefined,
	});
}

export function readDecisions(workspaceDir: string): Array<{ name: string; content: string }> {
	const decisionsDir = join(workspaceDir, "decisions");
	if (!existsSync(decisionsDir)) return [];
	return readdirSync(decisionsDir)
		.filter((name) => name.endsWith(".md"))
		.sort()
		.reverse()
		.map((name) => ({
			name,
			content: readFileSync(join(decisionsDir, name), "utf-8"),
		}));
}

export function contextFileExists(workspaceDir: string, file: string): boolean {
	return existsSync(join(workspaceDir, file));
}
