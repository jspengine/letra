import { Command } from "commander";

/**
 * ITEM-97 AC1: `letra sitrep` is gone. For one cycle the name still answers, with a
 * refusal that teaches the one path; the next release removes it.
 */
export const SITREP_REMOVED_MESSAGE =
	"`letra sitrep` foi removido: a direção é a única resposta para \"onde estamos\". Use `letra resume` (visão curta) ou `letra direction --item <ITEM>`.";

export default function () {
	return new Command("sitrep")
		.description("Removido: use `letra resume` ou `letra direction`")
		.allowUnknownOption(true)
		.allowExcessArguments(true)
		.helpOption(false)
		.action(() => {
			process.stderr.write(`${SITREP_REMOVED_MESSAGE}\n`);
			process.exitCode = 2;
		});
}