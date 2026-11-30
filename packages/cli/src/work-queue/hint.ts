/**
 * ITEM-71 AC8: what the workspace direction says about the next work. The direction does
 * not choose and does not claim (it is a reading): it names the role that has eligible
 * work and the command that asks for it. The operation chooses.
 */
import { resolveActiveFlow } from "../flow-definition/resolve.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { roleFlowStages, selectWork } from "./select.js";

export interface NextWorkHint {
	/** Roles that have at least one eligible item, in flow order. */
	roles: string[];
	/** How many items the first of those roles could take now. */
	eligible: number;
	nextCommand: string;
}

export function nextWorkHint(root: string, executorId?: string | null): NextWorkHint | null {
	try {
		const workflow = loadWorkflow(root);
		const flow = resolveActiveFlow(root).flow;
		if (!workflow || !flow) return null;
		const staffed = [
			...new Set(
				[...flow.stages]
					.sort((a, b) => a.order - b.order)
					.flatMap((stage) => (roleFlowStages(flow, stage.roleIds).some((entry) => entry.id === stage.id) ? stage.roleIds : [])),
			),
		];
		const withWork = staffed
			.map((role) => ({ role, count: selectWork({ workflow, flow, roles: [role] }).eligible.length }))
			.filter((entry) => entry.count > 0);
		const first = withWork[0];
		if (!first) return null;
		return {
			roles: withWork.map((entry) => entry.role),
			eligible: first.count,
			nextCommand: `letra work next --role ${first.role} --executor ${executorId ?? "<executor-id>"}`,
		};
	} catch {
		return null;
	}
}