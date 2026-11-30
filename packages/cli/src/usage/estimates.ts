/**
 * Benchmark estimates for the calibration view (ITEM-93 AC8). They come from
 * the ITEM-49 benchmark in fixture mode (`ceil(characters / 4)`), never from
 * the user's workspace.
 */
import type { BenchEstimates } from "./report.js";

export async function loadBenchEstimates(): Promise<BenchEstimates> {
	const { runContextCostBench } = await import("../bench/context-cost.js");
	const report = await runContextCostBench({ mode: "fixture" });
	const tokens = (name: string) => report.measures[name]?.tokens;
	const operationTokens: Record<string, number> = {};
	for (const [tool, measure] of [
		["claim", "operation.claim"],
		["complete_ac", "operation.complete_ac"],
		["get_direction", "direction.mcp.item"],
	] as const) {
		const value = tokens(measure);
		if (value !== undefined) operationTokens[tool] = value;
	}
	return {
		source: `context-cost benchmark, fixture, ${report.tokenEstimate}`,
		toolsListAgentTokens: tokens("mcp.tools_list.agent") ?? 0,
		operationTokens,
	};
}
