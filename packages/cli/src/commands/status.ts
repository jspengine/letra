import { pathToFileURL } from "node:url";
import chalk from "chalk";
import { listWorkspaces, getWorkspacePath } from "../workspace/index.js";

export async function status(_cwd?: string): Promise<void> {
	console.log(chalk.bold("\n╔══════════════════════════════════════╗"));
	console.log(chalk.bold("║     Workspaces Disponíveis           ║"));
	console.log(chalk.bold("╚══════════════════════════════════════╝\n"));

	const workspaces = listWorkspaces();
	if (workspaces.length === 0) {
		console.log("  Nenhum workspace encontrado.");
		console.log(`  Crie um com: ${chalk.cyan("letra init")} (nome da pasta) ou ${chalk.cyan("letra init --workspace <nome>")}`);
	} else {
		for (const ws of workspaces) {
			console.log(`  ${chalk.green("●")} ${chalk.bold(ws.name)}`);
			console.log(`    ID: ${ws.id}`);
			console.log(`    Template: ${ws.templateId}`);
			console.log(`    Criado: ${new Date(ws.createdAt).toLocaleDateString()}`);
			console.log(
				`    Arquivo: ${pathToFileURL(`${getWorkspacePath(ws.name)}/workspace.json`).href}`,
			);
			console.log();
		}
	}
	console.log();
}
