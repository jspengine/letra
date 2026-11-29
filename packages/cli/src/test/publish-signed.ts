import { existsSync } from "node:fs";
import { join } from "node:path";
import { signLocalOperation } from "../identity/signing.js";
import { getLetraDir } from "../workspace/resolver.js";
import {
	getWorkflowDraft,
	publishWorkflowDraft,
	type WorkflowVersion,
	workflowPublicationDetails,
} from "../workflow-versions/service.js";

/**
 * Test helper (ITEM-69 AC11): publishing a workflow version is signed. Tests
 * that only need a published version sign it as the local human, the way the
 * CLI does after the person confirms. When the actor is not the local
 * identity no proof can be issued, and the domain's own refusal is kept.
 */
export function publishSigned(
	root: string,
	workflowId: string,
	input: Omit<Parameters<typeof publishWorkflowDraft>[2], "proof">,
	faultInjection?: Parameters<typeof publishWorkflowDraft>[3],
): WorkflowVersion {
	let proof: ReturnType<typeof signLocalOperation> | undefined;
	try {
		// Never create an identity as a side effect of the helper.
		if (!existsSync(join(getLetraDir(root), "identity", "local.json")))
			throw new Error("LOCAL_IDENTITY_REQUIRED");
		proof = signLocalOperation(
			root,
			input.actor,
			"workflow.publish",
			workflowPublicationDetails(getWorkflowDraft(root, workflowId).content, input.reason),
		);
	} catch {
		proof = undefined;
	}
	return publishWorkflowDraft(root, workflowId, { ...input, proof }, faultInjection);
}
