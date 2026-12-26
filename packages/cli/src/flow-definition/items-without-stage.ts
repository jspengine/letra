import type { ResolvedFlowDefinition } from "@letra/types";
import type { Workflow } from "../commands/flow-init.js";
import { resolveActiveFlowFor } from "./resolve.js";

export function itemsWithoutWorkflowStage(root: string, workflow: Workflow): string[] {
	const versions = new Map<string, Set<string>>();
	return workflow.items.flatMap((item) => {
		const version = item.workflowVersionId;
		if (!version) return [];
		let stages = versions.get(version);
		if (!stages) {
			let flow: ResolvedFlowDefinition | null = null;
			try {
				flow = resolveActiveFlowFor(root, workflow, { workflowVersionId: version }).flow;
			} catch {
				// Uma versão indisponível também não oferece uma coluna válida.
			}
			stages = new Set(flow?.stages.map((stage) => stage.id));
			versions.set(version, stages);
		}
		return stages.has(item.stage) ? [] : [item.id];
	});
}
