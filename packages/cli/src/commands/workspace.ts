import { resolveCliActor, detectAgentRuntime } from "../identity/agent-runtime.js";
import { requireLocalHumanStrict } from "../identity/guard.js";
import { Command } from "commander";
import { previewStateMigration, applyStateMigration } from "../storage/state-migration.js";
export default function workspaceCommand(): Command {
	const command = new Command("workspace").description("Manutenção do estado do workspace");
	command
		.command("migrate-state")
		.description("Confere a migração de arquivos 0.15 para SQLite")
		.option("--apply", "Aplica após conferir e preservar o backup integral")
		.action((options: { apply?: boolean }) => {
			try {
				const root = process.cwd();
				if (options.apply) {
					if (detectAgentRuntime()) {
						console.log(
							JSON.stringify({
								outcome: "rejected",
								humanRequired: true,
								reasonCode: "HUMAN_REQUIRED",
								reason: "Execute a migração no seu terminal, fora do agente.",
							}),
						);
						process.exitCode = 1;
						return;
					}
					const actor = resolveCliActor(root);
					const refusal = requireLocalHumanStrict(root, actor, "workspace.migrate-state");
					if (refusal) throw new Error(refusal);
					const result = applyStateMigration(root, actor);
					console.log(
						JSON.stringify(
							{
								message: result.alreadyMigrated
									? "já migrado"
									: "migração concluída",
								...result,
							},
							null,
							2,
						),
					);
				} else {
					const result = previewStateMigration(root);
					console.log(
						JSON.stringify(
							{
								...result,
								message: "alreadyMigrated" in result ? "já migrado" : "simulação",
							},
							null,
							2,
						),
					);
				}
			} catch (error) {
				console.error(error instanceof Error ? error.message : String(error));
				process.exitCode = 1;
			}
		});
	return command;
}
