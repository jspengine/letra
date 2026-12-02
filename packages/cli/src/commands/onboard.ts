import { resolve } from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import { SKILL_TOOLS, installOnboardSkill, parseSkillTools } from "../onboarding/install-skill.js";

/** `letra onboard --install-skill <tools>` (ITEM-107). */
export default function onboardCommand(): Command {
	return new Command("onboard")
		.description("Instala a skill de onboarding do Letra na ferramenta de IA do projeto")
		.requiredOption(
			"--install-skill <tools>",
			`Ferramentas, separadas por vírgula (${SKILL_TOOLS.join(", ")})`,
		)
		.option("--force", "Regrava o arquivo mesmo que você o tenha editado")
		.action((options: { installSkill: string; force?: boolean }) => {
			const root = resolve(process.cwd());
			const ids = parseSkillTools(options.installSkill);
			const outcome = installOnboardSkill(root, ids, { force: options.force });
			if (outcome.invalid.length > 0 || ids.length === 0) {
				const bad = outcome.invalid.length > 0 ? outcome.invalid.join(", ") : "(nenhuma)";
				console.log(
					chalk.red(
						`Ferramenta não suportada: ${bad}. Aceitas: ${SKILL_TOOLS.join(", ")}. Nada foi escrito.`,
					),
				);
				process.exitCode = 1;
				return;
			}
			for (const result of outcome.results) {
				const label = {
					written: "criado",
					unchanged: "já estava em dia",
					updated: "atualizado",
					edited: "NÃO alterado (você editou este arquivo)",
				}[result.state];
				console.log(
					`  ${result.state === "edited" ? chalk.yellow("!") : chalk.green("✓")} ${result.tool}: ${result.path} ${chalk.gray(`(${label})`)}`,
				);
			}
			const edited = outcome.results.filter((result) => result.state === "edited");
			if (edited.length > 0) {
				console.log(
					chalk.yellow(
						`  Para sobrescrever as suas edições: letra onboard --install-skill ${edited.map((result) => result.tool).join(",")} --force`,
					),
				);
				process.exitCode = 1;
			}
		});
}
