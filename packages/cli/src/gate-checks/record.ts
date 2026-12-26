/** ITEM-172: the result of a gate's commands, kept on the item, and what it proves now. */
import type { GateCheckRecord, ResolvedGateCommand } from "@letra/types";
import { readCheckout } from "./checkout.js";

export interface GateChecksVerdict {
	allowed: boolean;
	reasonCode?: string;
	reason?: string;
	/** The commit the gate accepted, for the audit of the passage. */
	commit?: string;
}

/** The refusal of a record whose commands did not all pass, or null. */
export function failedCommandVerdict(record: GateCheckRecord): GateChecksVerdict | null {
	const failed = record.commands.find((command) => command.exitCode !== 0);
	if (!failed) return null;
	const tail = failed.outputTail ? `\nFinal da saída:\n${failed.outputTail}` : "";
	if (failed.failure === "timeout")
		return {
			allowed: false,
			reasonCode: "GATE_CHECKS_TIMEOUT",
			reason: `O comando "${failed.id}" passou do tempo limite e foi encerrado.${tail}`,
		};
	if (failed.failure === "unavailable")
		return {
			allowed: false,
			reasonCode: "GATE_CHECKS_COMMAND_UNAVAILABLE",
			reason: `O comando "${failed.id}" não pôde ser iniciado.${tail}`,
		};
	return {
		allowed: false,
		reasonCode: "GATE_CHECKS_FAILED",
		reason:
			failed.exitCode === null
				? `O comando "${failed.id}" foi interrompido antes de terminar.${tail}`
				: `O comando "${failed.id}" saiu com código ${failed.exitCode}.${tail}`,
	};
}

/** Whether the stored result still proves the gate: same gate, same version, same clean commit, all passed. */
export function evaluateGateChecks(input: {
	gateId: string;
	workflowVersionId: string | null | undefined;
	commands: ResolvedGateCommand[];
	record: GateCheckRecord | undefined;
}): GateChecksVerdict {
	const { gateId, workflowVersionId, commands, record } = input;
	if (commands.length === 0)
		return {
			allowed: false,
			reasonCode: "GATE_CHECK_UNCONFIGURED",
			reason: `O gate "${gateId}" não declara comandos válidos na versão publicada do fluxo.`,
		};
	if (!record || record.schemaVersion !== "1")
		return {
			allowed: false,
			reasonCode: "GATE_CHECKS_MISSING",
			reason: `Os comandos do gate "${gateId}" ainda não foram executados pelo Letra para este item.`,
		};
	const stale = (why: string): GateChecksVerdict => ({
		allowed: false,
		reasonCode: "GATE_CHECKS_STALE",
		reason: `O resultado dos comandos do gate "${gateId}" não vale mais: ${why}. Execute-os de novo.`,
	});
	if (
		record.gateId !== gateId ||
		!workflowVersionId ||
		record.workflowVersionId !== workflowVersionId
	)
		return stale("ele é de outra versão do fluxo");
	const checkout = readCheckout(record.root);
	if (!checkout) return stale("a pasta testada não existe mais ou não usa git");
	if (checkout.commit !== record.commit)
		return stale(
			`o commit testado foi ${record.commit.slice(0, 12)} e a pasta está em ${checkout.commit.slice(0, 12)}`,
		);
	if (checkout.dirty) return stale("a pasta testada tem mudanças sem commit");
	const failed = failedCommandVerdict(record);
	if (failed) return failed;
	const complete =
		record.outcome === "passed" &&
		record.commands.length === commands.length &&
		commands.every((command, index) => record.commands[index]?.id === command.id);
	if (!complete) return stale("ele não cobre todos os comandos declarados");
	return { allowed: true, commit: record.commit };
}
