/**
 * ITEM-40 AC1: the revision an operation returns (`afterRevision`) is the one
 * the public query (`letra direction --item`) returns right after it, whether
 * the operation was accepted or refused. An agent chains one operation into the
 * next with it and never has to ask again.
 *
 * The list below covers every MCP tool of the `agent` profile that answers with
 * a `nextDirection`, plus `update_item` and `link_item_spec`. A tool added to
 * the profile without an entry here fails the last test, so a new operation
 * cannot compute its own direction unnoticed.
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { AGENT_PROFILE_TOOLS } from "../mcp/server.js";
import {
	claimOperation,
	completeAcOperation,
	linkItemSpecOperation,
	recordExecutionEvent,
	requestHandoffOperation,
	requestPassageOperation,
	requestReworkOperation,
	runGateChecksOperation,
	runSecurityReviewOperation,
	runValidationOperation,
	submitEvidenceOperation,
	updateItemOperation,
	type OperationResult,
} from "./service.js";

/** Tools of the agent profile that only read: they answer with no operation result. */
const READ_ONLY_TOOLS = new Set(["get_direction", "get_active_spec", "load_reference", "list_workspaces", "select_workspace"]);

/**
 * ITEM-71: `next_work` is asked of the workspace, not of an item: it selects one and hands the
 * claim to `claim`, so its accepted answer is the claim step above and its afterRevision is
 * checked against the item query in work-queue/next-work.test.ts.
 */
const WORKSPACE_SCOPED_TOOLS = new Set(["next_work"]);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Step {
	/** Name of the MCP tool this step exercises (or of the extra operation). */
	tool: string;
	run: (context: { root: string; runId: string; expectedRevision: string }) =>
		| Promise<OperationResult>
		| OperationResult;
}

const common = { actor: "implementer", executorId: "bench" };

const steps: Step[] = [
	{
		tool: "claim",
		run: ({ root, expectedRevision }) =>
			claimOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				actor: "implementer",
				executorId: "bench",
				capability: "write_code",
				ttlMinutes: 60,
				expectedRevision,
				reason: "chain: claim",
			}),
	},
	{
		tool: "update_item",
		run: ({ root, expectedRevision }) =>
			updateItemOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				description: "Primary benchmark item (edited)",
				actor: "implementer",
				expectedRevision,
				reason: "chain: update",
			}),
	},
	{
		tool: "link_item_spec",
		run: ({ root, runId, expectedRevision }) =>
			linkItemSpecOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				specId: "bench-refusal",
				runId,
				...common,
				expectedRevision,
				reason: "chain: link",
			}),
	},
	{
		tool: "execution_event",
		run: ({ root, expectedRevision }) =>
			recordExecutionEvent(root, {
				itemId: FIXTURE_ITEM_ID,
				status: "started",
				...common,
				expectedRevision,
				reason: "chain: event",
			}),
	},
	{
		tool: "submit_evidence",
		run: ({ root, expectedRevision }) =>
			submitEvidenceOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				evidence: [{ kind: "command", value: "npm test", source: "vitest" }],
				...common,
				expectedRevision,
				reason: "chain: evidence",
			}),
	},
	{
		tool: "validate",
		run: ({ root, runId, expectedRevision }) =>
			runValidationOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				runId,
				...common,
				expectedRevision,
				reason: "chain: validate",
			}),
	},
	{
		tool: "complete_ac",
		run: ({ root, runId, expectedRevision }) =>
			completeAcOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC1",
				runId,
				evidence: ["chain evidence"],
				...common,
				expectedRevision,
				reason: "chain: complete AC1",
			}),
	},
	{
		tool: "run_gate_checks",
		run: ({ root, expectedRevision }) =>
			runGateChecksOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				codeRoot: root,
				...common,
				expectedRevision,
				reason: "chain: gate checks",
			}),
	},
	{
		tool: "security_review",
		run: ({ root, expectedRevision }) =>
			runSecurityReviewOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				...common,
				expectedRevision,
				reason: "chain: security review",
			}),
	},
	{
		tool: "request_rework",
		run: ({ root, expectedRevision }) =>
			requestReworkOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acceptanceCriteria: [{ description: "chain: fix something" }],
				actor: "reviewer",
				expectedRevision,
				reason: "chain: rework",
			}),
	},
	{
		tool: "request_handoff",
		run: ({ root, expectedRevision }) =>
			requestHandoffOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				to: "reviewer",
				summary: "chain: handoff",
				evidence: ["chain evidence"],
				...common,
				expectedRevision,
				reason: "chain: handoff",
			}),
	},
	{
		tool: "request_passage",
		run: ({ root, runId, expectedRevision }) =>
			requestPassageOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				to: "reviewer",
				targetStageId: "review",
				summary: "chain: passage",
				evidence: ["chain evidence"],
				runId,
				...common,
				expectedRevision,
				reason: "chain: passage",
			}),
	},
];

describe("operation revisions chain (ITEM-40 AC1)", () => {
	it("returns, for every operation, the revision the public query returns next", async () => {
		const root = createBenchFixture();
		roots.push(root);
		const query = (): string =>
			resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision;
		const mismatches: string[] = [];
		const outcomes: string[] = [];

		for (const step of steps) {
			const runId =
				readExecutionRuns(root).runs.find((run) => run.itemId === FIXTURE_ITEM_ID)?.id ??
				"";
			const result = await step.run({ root, runId, expectedRevision: query() });
			outcomes.push(`${step.tool}:${result.outcome}/${result.reasonCode}`);
			const next = query();
			if (result.afterRevision !== next) {
				mismatches.push(
					`${step.tool} (${result.outcome}/${result.reasonCode}): afterRevision ${result.afterRevision.slice(7, 15)} != query ${next.slice(7, 15)}`,
				);
			}
		}

		expect(mismatches, `outcomes: ${outcomes.join(", ")}`).toEqual([]);
	}, 120_000);

	it("covers every operation tool of the agent profile", () => {
		const covered = new Set(steps.map((step) => step.tool));
		const operationTools = [...AGENT_PROFILE_TOOLS].filter(
			(tool) => !READ_ONLY_TOOLS.has(tool) && !WORKSPACE_SCOPED_TOOLS.has(tool),
		);
		expect(operationTools.filter((tool) => !covered.has(tool))).toEqual([]);
		expect(covered.has("update_item")).toBe(true);
		expect(covered.has("link_item_spec")).toBe(true);
	});
});
