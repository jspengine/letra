import type { EffectivePolicy } from "../workflow-policy/policy.js";
import { type HumanPresenceRequest, signWithHumanPresence } from "./presence.js";
import type { SignedOperationProof } from "./signing.js";

/**
 * ITEM-69 AC7: the CLI reads the effective policy before calling the
 * operation and asks the person to confirm only where the workflow declares
 * `presence: required`. Without the declaration it never interrupts. The
 * signer is the human actor, or the human an agent acts for; inside an agent
 * the confirmation is refused, so the operation reaches the domain unsigned
 * and is refused there with HUMAN_PRESENCE_REQUIRED, audited.
 */
export async function presenceProofFor(
	root: string,
	signer: { actor: string; onBehalfOf?: string },
	policy: EffectivePolicy | null,
	operation: string,
	details: unknown,
	request: HumanPresenceRequest,
): Promise<SignedOperationProof | undefined> {
	if (policy?.presence !== "required") return undefined;
	const human = signer.actor.startsWith("human:") ? signer.actor : signer.onBehalfOf;
	if (!human) return undefined;
	return (await signWithHumanPresence(root, human, operation, details, request)).proof;
}
