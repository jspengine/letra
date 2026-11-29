import chalk from "chalk";

/**
 * ITEM-11 AC1: a legacy command that used to write the workflow directly.
 *
 * It no longer changes anything. For one release it answers with the domain
 * operation that replaces it, so scripts and agents that still call it learn
 * the right path instead of reading "unknown command"; it exits 1 so nobody
 * mistakes the refusal for success. Removal follows in a later release.
 */
export interface LegacyRedirect {
	/** The legacy command as the user typed it, e.g. "flow claim". */
	command: string;
	/** The command to run instead, with placeholders for what the caller must fill. */
	nextCommand: string;
	/** Why the legacy path is gone, in one sentence. */
	reason: string;
}

export const LEGACY_COMMAND_REDIRECTED = "LEGACY_COMMAND_REDIRECTED";

export function redirectLegacyCommand(redirect: LegacyRedirect): void {
	process.stderr.write(
		`${chalk.yellow(`${LEGACY_COMMAND_REDIRECTED}:`)} \`letra ${redirect.command}\` não altera mais o workflow. ${redirect.reason}\n` +
			`Próximo passo: ${redirect.nextCommand}\n`,
	);
	process.exitCode = 1;
}

/** The redirect table registered in the ITEM-11 spec (decisions). */
export const LEGACY_REDIRECTS = {
	claim: {
		command: "flow claim",
		nextCommand:
			"letra operation claim <item-id> --executor <executor-id> --capability <capability> --expected-revision <revision> --reason <reason>",
		reason: "O claim gravado direto não era visto pelo modelo de domínio (ITEM-26).",
	},
	release: {
		command: "flow release",
		nextCommand:
			"letra operation release <item-id> --expected-revision <revision> --reason <reason>",
		reason: "Liberar um claim é uma operação de domínio, com revisão e ator.",
	},
	ac: {
		command: "flow ac",
		nextCommand:
			"letra operation complete-ac <ac-id> --item <item-id> --expected-revision <revision> --reason <reason>",
		reason: "Concluir um AC passa pela operação, que registra a evidência e o ator.",
	},
	edit: {
		command: "flow edit",
		nextCommand:
			"letra flow workflow draft <workflow-id>  (depois: letra flow workflow publish <workflow-id>)",
		reason: "O workflow muda por versão publicada, não por edição direta.",
	},
	import: {
		command: "flow import",
		nextCommand:
			"letra flow backlog import github <repo> | linear <team>  (itens)  ou  letra flow workflow draft <workflow-id>  (definição)",
		reason: "Substituir o workflow.json inteiro apagava itens, claims e decisões sem auditoria.",
	},
	bind: {
		command: "flow bind",
		nextCommand:
			"letra flow workflow draft <workflow-id>  (depois: letra flow workflow publish <workflow-id>)",
		reason: "Trocar o template do workflow é publicar uma nova versão.",
	},
	phaseTransition: {
		command: "flow phase-transition",
		nextCommand:
			"letra flow serve --autopilot  (ou: letra flow phases <item-id> para consultar a fase)",
		reason: "O estado de fase era gravado sem revisão nem ator; o dispatcher avança as fases pelas operações de domínio.",
	},
	phaseRun: {
		command: "flow phase-run",
		nextCommand:
			"letra flow serve --autopilot  (ou: letra flow phases <item-id> para consultar a fase)",
		reason: "O estado de fase era gravado sem revisão nem ator; o dispatcher avança as fases pelas operações de domínio.",
	},
	autopilot: {
		command: "flow autopilot",
		nextCommand: "letra flow serve --autopilot",
		reason: "O autopilot por item gravava o workflow direto; o dispatcher do servidor usa as operações de domínio.",
	},
	specLink: {
		command: "spec link",
		nextCommand:
			"letra operation link-item-spec <item-id> --spec <spec-id> --run <run-id> --executor <executor-id> --expected-revision <revision> --reason <reason>",
		reason: "Vincular uma spec passa pela operação, com revisão e ator.",
	},
} satisfies Record<string, LegacyRedirect>;
