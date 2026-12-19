import { resolveCliActor, detectAgentRuntime } from "../identity/agent-runtime.js";
import { requireLocalHumanStrict } from "../identity/guard.js";
import { Command } from "commander";
import {
	previewStateMigration,
	applyStateMigration,
	redactMachinePaths,
} from "../storage/state-migration.js";
export default function workspaceCommand(): Command {
	const command = new Command("workspace").description("Manutenção do estado do workspace");
	command
		.command("migrate-state")
		.description("Confere a migração de arquivos 0.15 para SQLite")
		.option("--apply", "Aplica após conferir e preservar o backup integral")
		.option(
			"--interrupted-pid <pid>",
			"Confirma que esse processo, apontado pelo diário, não é a migração (número reaproveitado depois de uma queda)",
		)
		.action((options: { apply?: boolean; interruptedPid?: string }) => {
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
					const interruptedPid =
						options.interruptedPid === undefined
							? undefined
							: Number(options.interruptedPid);
					// ITEM-154 R3 (P3): a PID is a positive integer; 0 and -1 are refused.
					if (
						interruptedPid !== undefined &&
						(!/^[1-9]\d*$/.test(String(options.interruptedPid)) ||
							!Number.isSafeInteger(interruptedPid))
					)
						throw new Error(
							"--interrupted-pid precisa ser um número de processo: um inteiro positivo.",
						);
					const result = applyStateMigration(root, actor, { interruptedPid });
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
				// ITEM-154 R7 (AC15): no absolute path of the machine in what is printed.
				const message = error instanceof Error ? error.message : String(error);
				console.error(redactMachinePaths(message, process.cwd()));
				process.exitCode = 1;
			}
		});
	return command;
}
