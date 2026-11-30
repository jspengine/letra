import type { ResolvedFlowDefinition } from "@letra/types";
import type { Workflow } from "../commands/flow-init.js";
import { resolveActiveFlowFor } from "../flow-definition/resolve.js";

/**
 * "Final stage" is a ZONE of the published workflow definition (`done`), never
 * a stage name: the engine does not know stage names (ITEM-87).
 */
export function isFinalStage(
	flow: Pick<ResolvedFlowDefinition, "stages"> | null | undefined,
	stageId: string | undefined,
): boolean {
	if (!flow || !stageId) return false;
	return flow.stages.find((stage) => stage.id === stageId)?.zone === "done";
}

/**
 * The ids of the items that already sit in a final stage, each judged by the
 * definition it is pinned to. An item whose definition cannot be resolved is
 * not final: when in doubt a Run stays active.
 */
export function itemsInFinalStage(root: string, workflow: Workflow | null): Set<string> {
	const finished = new Set<string>();
	if (!workflow) return finished;
	const flows = new Map<string, ResolvedFlowDefinition | null>();
	for (const item of workflow.items ?? []) {
		const key = item.workflowVersionId ?? "";
		if (!flows.has(key)) {
			try {
				flows.set(
					key,
					resolveActiveFlowFor(root, workflow, {
						itemId: item.id,
						workflowVersionId: item.workflowVersionId,
					}).flow,
				);
			} catch {
				flows.set(key, null);
			}
		}
		if (isFinalStage(flows.get(key), item.stage)) finished.add(item.id);
	}
	return finished;
}
