import { Command } from "commander";
import { loadWorkspaceInfo, listWorkspaces } from "../workspace/index.js";
import { addFolder, removeFolder } from "../workspace/folders.js";
import { WorkspaceFileError } from "../workspace/schema.js";

function workspaceName(option: string | undefined): string {
	if (option) {
		if (!loadWorkspaceInfo(option)) throw new Error(`Workspace "${option}" não encontrado em ~/.letra/workspaces.`);
		return option;
	}
	const all = listWorkspaces();
	throw new Error(
		all.length
			? `Informe o workspace com --workspace <nome>. Disponíveis: ${all.map((w) => w.name).join(", ")}.`
			: "Nenhum workspace encontrado. Rode `letra init` primeiro.",
	);
}

function fail(error: unknown): void {
	console.error(error instanceof WorkspaceFileError || error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

export default function folderCommand(): Command {
	const folder = new Command("folder").description("Gerencia as pastas e repositórios do workspace (workspace.json)");

	folder
		.command("add <caminho>")
		.description("Registra uma pasta; num repositório git grava a raiz e o remote origin")
		.option("--workspace <nome>", "Workspace que recebe a pasta")
		.option("--json", "Saída estruturada")
		.action((caminho: string, options: { workspace?: string; json?: boolean }) => {
			try {
				const result = addFolder(workspaceName(options.workspace), caminho);
				console.log(
					options.json
						? JSON.stringify(result, null, 2)
						: `${result.added ? "Pasta adicionada" : "Pasta já registrada"}: ${result.folder.name} (${result.folder.path})`,
				);
			} catch (error) {
				fail(error);
			}
		});

	folder
		.command("remove <nome>")
		.description("Remove uma pasta do workspace pelo nome")
		.option("--workspace <nome>", "Workspace de onde a pasta sai")
		.option("--json", "Saída estruturada")
		.action((nome: string, options: { workspace?: string; json?: boolean }) => {
			try {
				const result = removeFolder(workspaceName(options.workspace), nome);
				console.log(options.json ? JSON.stringify(result, null, 2) : `Pasta removida: ${result.folder.name}`);
			} catch (error) {
				fail(error);
			}
		});

	return folder;
}
