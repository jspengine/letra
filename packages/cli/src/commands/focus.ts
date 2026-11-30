import chalk from "chalk";
import { Command } from "commander";

/**
 * ITEM-78: `letra focus` and the focus.md it wrote are gone. The direction of an
 * item carries what focus.md used to (the spec Outcome, the spec paths and the
 * rework history), so the command only teaches the new path, for one cycle, and
 * exits 1 so nobody mistakes the refusal for success.
 */
export const FOCUS_COMMAND_REMOVED = "FOCUS_COMMAND_REMOVED";

export default function () {
	return new Command("focus")
		.description("Removed: use `letra direction --item <ITEM-ID>`")
		.argument("[args...]", "ignored")
		.allowUnknownOption()
		.action(() => {
			process.stderr.write(
				`${chalk.yellow(`${FOCUS_COMMAND_REMOVED}:`)} \`letra focus\` não existe mais, e o focus.md deixou de ser gerado. ` +
					"O objetivo da spec, os caminhos da spec e dos ACs e o histórico de rework vêm na direção do item.\n" +
					"Próximo passo: letra direction --item <ITEM-ID> --json\n",
			);
			process.exitCode = 1;
		});
}
