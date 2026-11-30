/**
 * ITEM-45 (spec nextcommand-correto-em-direcao-e-recusa): the principal
 * `nextCommand` of a direction, the next step of the item that runs as it is.
 *
 * It is a pure function of what the direction already hashes (the item, its
 * stage and the flow), never of the clock: the revision must not change as time
 * passes. The revision is written as `<REVISION>`, which `sealRevision` fills
 * with the direction's own revision, so the command carries what the public
 * query returns. When Letra does not know the right command, or the next step
 * belongs to a human or to the agent's own work, there is none.
 */
import type { ResolvedFlowDefinition, ResolvedFlowStage } from "@letra/types";
import {
	claimCommand,
	claimTarget,
	requiredCapability,
	shellArg,
} from "../domain-operations/operation-commands.js";

interface ClaimedItem {
	id: string;
	claimedBy?: string | null;
	claimExecutorId?: string | null;
	claimCapability?: string | null;
	/** A handoff nobody took yet reserves the claim for its recipient (expired or not, the recipient may still take it). */
	handoff?: { to: string; status?: string } | null;
}

/** The real CLI command of `security_review`, which differs from the operation id. */
export function securityReviewCommand(item: ClaimedItem): string | undefined {
	if (!item.claimedBy || !item.claimExecutorId) return undefined;
	// `letra security review` acts as `security` unless told otherwise.
	const actor = item.claimedBy === "security" ? "" : ` --actor ${item.claimedBy}`;
	return `letra security review ${item.id}${actor} --executor ${item.claimExecutorId} --expected-revision <REVISION> --reason ${shellArg(`Revisao de Security escopada do ${item.id}`)}`;
}

/**
 * The next step of an item, or undefined:
 * - no item, a finished stage or a stage no agent role staffs: nothing to run;
 * - claimed in a stage where `security_review` applies with the claim it
 *   needs: the review;
 * - claimed otherwise: the work is the agent's own (a criterion needs its
 *   evidence, which only the agent has), so there is no command;
 * - unclaimed: the claim of the stage's work, when the executor is known (the
 *   stage's preferred executor; Letra never guesses one).
 */
export function principalNextCommand(
	item: (ClaimedItem & { stage: string }) | null,
	stage: ResolvedFlowStage | null,
	flow: ResolvedFlowDefinition | null,
): string | undefined {
	if (!item || !stage || !flow) return undefined;
	if (stage.zone === "done") return undefined;
	if (stage.roleIds.length === 0 && stage.agents.length === 0) return undefined;
	if (item.claimedBy) {
		const review = flow.operations.security_review;
		const applies =
			review !== undefined &&
			(review.allowedInStages.includes("*") || review.allowedInStages.includes(stage.id)) &&
			item.claimCapability === requiredCapability("security_review", stage.id, flow);
		return applies ? securityReviewCommand(item) : undefined;
	}
	const executorId = stage.preferredExecutor?.trim();
	const pending =
		item.handoff && (item.handoff.status === undefined || item.handoff.status === "pending")
			? item.handoff.to
			: undefined;
	if (pending?.startsWith("human")) return undefined;
	const target = claimTarget(flow, stage, "complete_ac", pending);
	if (!executorId || !target || (pending && target.role !== pending)) return undefined;
	return claimCommand(
		item.id,
		target.role,
		target.capability,
		{ executorId, reason: `Assumir o ${item.id} no estagio ${stage.id}` },
		"<REVISION>",
	);
}
