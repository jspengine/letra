/**
 * ITEM-102: what an agent and a person see around the publication of a
 * workflow version. Publishing is the one step only a human signs, so a
 * refusal must say what to hand to the human, and the person must be able to
 * see what they are about to sign.
 */
import chalk from "chalk";
import type { HumanPresenceRefusal } from "../identity/presence.js";
import type { WorkflowDefinitionContent } from "./service.js";

export type PublicationRefusalCode = HumanPresenceRefusal;

const REASONS: Record<PublicationRefusalCode, string> = {
	AGENT_RUNTIME: "Publicar uma versão do workflow é uma decisão humana e não pode ser assinada dentro de um agente.",
	NO_INTERACTIVE_TERMINAL: "A assinatura exige um terminal interativo, e este não é um.",
	NOT_CONFIRMED: "A confirmação digitada não confere com a esperada; nada foi publicado.",
};

/** Said in every refusal: the agent hands the commands over instead of trying again. */
export const HAND_OVER_GUIDANCE =
	"Se você é um agente, não tente de novo: entregue os comandos abaixo ao humano e peça que rode no terminal dele, fora do agente.";

export interface PublicationRefusal {
	outcome: "rejected";
	reasonCode: PublicationRefusalCode;
	reason: string;
	humanRequired: true;
	nextCommand: string;
	previewCommand?: string;
}

export function publicationRefusal(code: PublicationRefusalCode, nextCommand: string, previewCommand?: string): PublicationRefusal {
	return {
		outcome: "rejected",
		reasonCode: code,
		reason: `${REASONS[code]} ${HAND_OVER_GUIDANCE}`,
		humanRequired: true,
		nextCommand,
		...(previewCommand ? { previewCommand } : {}),
	};
}

/** Prints the refusal as the operation contract does (JSON on stdout) and exits with 1. */
export function reportPublicationRefusal(refusal: PublicationRefusal): void {
	console.log(JSON.stringify(refusal, null, 2));
	process.exitCode = 1;
}

/** The literal command a person runs, with the reason quoted. */
export const quoteArg = (value: string): string => JSON.stringify(value);

interface PreviewStage {
	id?: string;
	name?: string;
	zone?: string;
	roleIds?: string[];
	allow?: string[];
	gate?: { id?: string; name?: string; type?: string } | null;
	preferredExecutor?: string;
}

/** What a person is about to sign: the flow, each stage, the hash and the command. */
export function printPublicationPreview(input: { content: WorkflowDefinitionContent; contentHash: string; reason: string; publishCommand: string }): void {
	const stages = (input.content.stages ?? []) as unknown as PreviewStage[];
	console.log(chalk.bold(`Prévia da publicação: ${input.content.name ?? "(sem nome)"}`));
	console.log(`  ${stages.length} estágio(s):`);
	for (const stage of stages) {
		const actors = (stage.allow?.length ? stage.allow : stage.roleIds) ?? [];
		const gate = stage.gate ? `${stage.gate.name ?? stage.gate.id ?? "gate"} (${stage.gate.type ?? "?"})` : "sem gate";
		const executor = stage.preferredExecutor ?? "executor de quem assume";
		console.log(`    - ${stage.id ?? "?"} [${stage.zone ?? "?"}] atua: ${actors.join(", ") || "qualquer um"} | gate: ${gate} | executor: ${executor}`);
	}
	console.log("  A assinatura cobre:");
	console.log(`    hash do conteúdo: ${input.contentHash}`);
	console.log(`    razão: ${input.reason}`);
	console.log("  Nada foi escrito nem assinado. Para publicar de verdade, rode no seu terminal, fora do agente:");
	console.log(`    ${input.publishCommand}`);
}
