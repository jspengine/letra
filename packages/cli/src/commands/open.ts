import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { findWorkspaceByRef, listWorkspaceEntries, type WorkspaceListEntry } from "../workspace/entry.js";
import { parseWorkspaceFile } from "../workspace/schema.js";

/** Agents `letra open` knows how to start. */
export const OPEN_TOOLS: Readonly<Record<string, { command: string; label: string }>> = {
	"claude-code": { command: "claude", label: "Claude Code" },
	codex: { command: "codex", label: "Codex" },
};

export interface OpenPlan {
	workspace: { id: string; name: string; path: string; resolution: "explicit" };
	tool: string;
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
}

export class OpenError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(`${code}: ${message}`);
	}
}

function pickFolder(entry: WorkspaceListEntry, folder?: string): string {
	if (folder) {
		const found = entry.folders.find((f) => f.name === folder);
		if (!found) {
			const known = entry.folders.map((f) => f.name).join(", ") || "nenhuma";
			throw new OpenError("FOLDER_NOT_FOUND", `A pasta "${folder}" não está no workspace "${entry.name}". Pastas: ${known}.`);
		}
		return found.path;
	}
	return entry.folders[0]?.path ?? entry.path;
}

/**
 * What `letra open <workspace>` would run: the agent chosen with --tool, or the one the workspace
 * names in `workspace.json` (`agent`), started in a folder of the workspace with LETRA_WORKSPACE
 * set, so every answer of the session says `resolution: explicit`. Starts nothing.
 */
export function planOpen(ref: string, options: { tool?: string; folder?: string } = {}): OpenPlan {
	const entry = findWorkspaceByRef(ref);
	if (!entry) {
		const names = listWorkspaceEntries().workspaces.map((w) => w.name).join(", ") || "nenhum";
		throw new OpenError("WORKSPACE_NOT_FOUND", `Workspace "${ref}" não encontrado. Disponíveis: ${names}. Para criar um: letra init.`);
	}
	const preferred = (parseWorkspaceFile(join(entry.path, "workspace.json")) as { agent?: unknown }).agent;
	const tool = options.tool ?? (typeof preferred === "string" ? preferred : undefined);
	if (!tool) {
		throw new OpenError("AGENT_REQUIRED", `O workspace "${entry.name}" não tem agente configurado. Use --tool <${Object.keys(OPEN_TOOLS).join("|")}>.`);
	}
	const spec = OPEN_TOOLS[tool];
	if (!spec) {
		throw new OpenError("AGENT_UNSUPPORTED", `Agente "${tool}" não suportado por letra open. Suportados: ${Object.keys(OPEN_TOOLS).join(", ")}.`);
	}
	const cwd = pickFolder(entry, options.folder);
	if (!existsSync(cwd)) throw new OpenError("FOLDER_MISSING", `A pasta ${cwd} não existe mais.`);
	return {
		workspace: { id: entry.id, name: entry.name, path: entry.path, resolution: "explicit" },
		tool,
		command: spec.command,
		args: [],
		cwd,
		env: { LETRA_WORKSPACE: entry.name },
	};
}

type Launch = (plan: OpenPlan) => number;

const launchInherited: Launch = (plan) =>
	spawnSync(plan.command, plan.args, {
		cwd: plan.cwd,
		env: { ...process.env, ...plan.env },
		stdio: "inherit",
		shell: process.platform === "win32",
	}).status ?? 1;

/** Plans and starts the agent. Returns the exit code of the agent. */
export function openWorkspace(ref: string, options: { tool?: string; folder?: string } = {}, launch: Launch = launchInherited): number {
	return launch(planOpen(ref, options));
}

export default function openCommand(): Command {
	return new Command("open")
		.description("Abre o agente no workspace, com o workspace explícito (resolution: explicit)")
		.argument("<workspace>", "id ou nome do workspace")
		.option("--tool <agente>", `Agente a iniciar (${Object.keys(OPEN_TOOLS).join(", ")}); sem isto vale o \`agent\` do workspace.json`)
		.option("--folder <nome>", "Pasta do workspace onde o agente inicia (padrão: a primeira)")
		.option("--dry-run", "Mostra o que seria executado, sem iniciar o agente")
		.option("--json", "Com --dry-run, imprime o plano em JSON")
		.action((workspace: string, options: { tool?: string; folder?: string; dryRun?: boolean; json?: boolean }) => {
			try {
				const plan = planOpen(workspace, options);
				if (options.dryRun) {
					console.log(options.json ? JSON.stringify(plan, null, 2) : `${plan.command} em ${plan.cwd} (LETRA_WORKSPACE=${plan.env.LETRA_WORKSPACE})`);
					return;
				}
				process.exitCode = launchInherited(plan);
			} catch (error) {
				console.error(error instanceof Error ? error.message : String(error));
				process.exitCode = 1;
			}
		});
}
