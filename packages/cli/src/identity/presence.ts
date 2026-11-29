import { createInterface } from "node:readline/promises";
import { type AgentEnv, detectAgentRuntime } from "./agent-runtime.js";
import { type SignedOperationProof, signLocalOperation } from "./signing.js";

/**
 * ITEM-10 + ADR workflow-como-fonte-unica-de-politica (D5, camada 3): the CLI
 * never signs a human decision on its own. Before the human key is used, a
 * person must be present at an interactive terminal and confirm the decision
 * by typing what is being decided. An agent runtime, a pipe or a script cannot
 * answer, so the operation reaches the domain unsigned and is refused there,
 * audited, with humanRequired.
 *
 * This raises the bar against mistakes and casual bypass; it does not stop an
 * agent that fakes a terminal and strips its markers. Keeping the key out of
 * the agent's reach (OS keystore with user presence) is the next step.
 */
export type HumanPresenceRefusal = "AGENT_RUNTIME" | "NO_INTERACTIVE_TERMINAL" | "NOT_CONFIRMED";

export interface HumanPresenceRequest {
	/** Shown to the person before the question, e.g. "Aprovar o gate do ITEM-10". */
	summary: string;
	/** What the person must type to confirm, e.g. the item ID. */
	expected: string;
}

export type HumanPresenceConfirmer = (
	request: HumanPresenceRequest,
) => Promise<HumanPresenceRefusal | null>;

export interface SignedWithPresence {
	proof?: SignedOperationProof;
	refusal?: HumanPresenceRefusal;
}

/** The real confirmer: an interactive terminal outside any agent runtime. */
export async function confirmHumanAtTerminal(
	request: HumanPresenceRequest,
	env: AgentEnv = process.env,
	stdin: NodeJS.ReadStream = process.stdin,
): Promise<HumanPresenceRefusal | null> {
	if (detectAgentRuntime(env)) return "AGENT_RUNTIME";
	if (!stdin.isTTY) return "NO_INTERACTIVE_TERMINAL";
	// The question goes to stderr so stdout stays the operation's JSON.
	const prompt = createInterface({ input: stdin, output: process.stderr });
	try {
		const answer = await prompt.question(
			`${request.summary}\nDigite ${request.expected} para confirmar: `,
		);
		return answer.trim() === request.expected ? null : "NOT_CONFIRMED";
	} finally {
		prompt.close();
	}
}

let confirmerForTests: HumanPresenceConfirmer | null = null;

/** Test seam: replace the terminal prompt; pass null to restore it. */
export function setHumanPresenceConfirmerForTests(confirmer: HumanPresenceConfirmer | null): void {
	confirmerForTests = confirmer;
}

const PRESENCE_MESSAGES: Record<HumanPresenceRefusal, string> = {
	AGENT_RUNTIME: "decisões humanas não são assinadas dentro de um agente",
	NO_INTERACTIVE_TERMINAL: "a assinatura exige um terminal interativo",
	NOT_CONFIRMED: "a confirmação digitada não corresponde",
};

/**
 * Signs `operation` for the local human only after presence is confirmed.
 * Without confirmation it returns no proof and the refusal, and the caller
 * still sends the operation so the domain refuses and audits it.
 */
export async function signWithHumanPresence(
	root: string,
	actor: string,
	operation: string,
	details: unknown,
	request: HumanPresenceRequest,
): Promise<SignedWithPresence> {
	const refusal = await (confirmerForTests ?? ((r) => confirmHumanAtTerminal(r)))(request);
	if (refusal) {
		process.stderr.write(`Assinatura humana não emitida: ${PRESENCE_MESSAGES[refusal]}.\n`);
		return { refusal };
	}
	return { proof: signLocalOperation(root, actor, operation, details) };
}
