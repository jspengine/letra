/**
 * ITEM-93 AC7: the optional `usage` field of `execution_event` is measured by the
 * ITEM-49 benchmark and must add less than 150 estimated tokens to the `agent`
 * profile `tools/list`.
 */
import { describe, expect, it } from "vitest";
import { runContextCostBench } from "../bench/context-cost.js";

/**
 * mcp.tools_list.agent of origin/main before ITEM-93 (`npm run bench:context`, fixture mode):
 * 2265, plus the 122 of the tool `next_work` (ITEM-71) and the 331 of `list_workspaces` and
 * `select_workspace` (ITEM-137), mais 174 da ferramenta
 * `migrate_items` (ITEM-126), medidos com e sem a ferramenta na lista. What this test
 * guards is the growth of `usage`, so the baseline moves with a new tool, never with a field.
 */
const BASELINE_AGENT_TOOLS_LIST_TOKENS = 2718 + 174;

describe("tools/list growth (AC7)", () => {
	it("stays below 150 estimated tokens", async () => {
		const report = await runContextCostBench({ mode: "fixture" });
		const after = report.measures["mcp.tools_list.agent"].tokens;
		expect(after - BASELINE_AGENT_TOOLS_LIST_TOKENS).toBeLessThan(150);
		expect(after).toBeGreaterThanOrEqual(BASELINE_AGENT_TOOLS_LIST_TOKENS);
	}, 60_000);
});
