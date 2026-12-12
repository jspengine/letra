import { existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { Command } from "commander";
import chalk from "chalk";
import { loadWorkflow } from "./flow-init.js";
import { applyClaudeSessionHooks } from "../adapters/claude-session-hooks.js";
import { regenerateLocationAdapters } from "../adapters/regenerate.js";
import { applyUsageHook, type UsageHookResult } from "../adapters/claude-settings.js";
import { getLetraDir, resolveWorkspaceRoot } from "./../workspace/resolver.js";
import { writeGateFor } from "../write-gate/workspace.js";

/**
 * Regenerate the agent instruction files of every location of the active
 * workspace (ITEM-19/27). Never writes workflow state: it only renders the
 * stable bootstrap. Human-authored files are reported as conflicts.
 */
export function regenerateWorkspaceAdapters(
	rootPath: string,
	options: { dryRun?: boolean } = {},
): { ok: boolean; filesUpdated: string[]; conflicts: string[]; error?: string } {
	const workflow = loadWorkflow(rootPath);
	if (!workflow) {
		const workflowFile = join(getLetraDir(rootPath), "workflow.json");
		return { ok: false, filesUpdated: [], conflicts: [], error: `No workflow found at ${workflowFile}` };
	}
	const resolution = resolveWorkspaceRoot(rootPath);
	const locations = (workflow.locations ?? []).length
		? (workflow.locations ?? []).map((location) => ({ path: location.path, adapters: location.adapters ?? [] }))
		: [{ path: resolution.locationPath, adapters: [] as string[] }];
	const filesUpdated: string[] = [];
	const conflicts: string[] = [];
	for (const location of locations) {
		if (!existsSync(location.path)) continue;
		const result = regenerateLocationAdapters(location.path, {
			tools: [...new Set([...(workflow.tools ?? []), ...location.adapters])],
			contentRoot: resolution.workspaceDir,
			dryRun: options.dryRun,
		});
		for (const file of result.files) {
			if (file.action === "conflict") conflicts.push(file.path);
			else if (file.action !== "unchanged") filesUpdated.push(file.path);
		}
		// ITEM-95: a project that uses Claude Code gets the session and guard hooks (settings.local.json).
		if ([...(workflow.tools ?? []), ...location.adapters].includes("claude-code")) {
			const hooks = applyClaudeSessionHooks(location.path, "install", { dryRun: options.dryRun });
			if (hooks.skipped) conflicts.push(hooks.path);
			else if (hooks.changed) filesUpdated.push(hooks.path);
		}
	}
	// ITEM-27: a session opened in the data dir itself gets the same orientation
	// (CLAUDE.md importing AGENTS.md). Instructions only: the MCP config belongs
	// to the project locations, and the user's own registration stays untouched.
	const dataDir = resolution.workspaceDir;
	const covered = new Set(locations.map((location) => resolve(location.path).toLowerCase()));
	if (existsSync(dataDir) && !covered.has(resolve(dataDir).toLowerCase())) {
		const result = regenerateLocationAdapters(dataDir, {
			tools: ["claude-code"],
			contentRoot: dataDir,
			dryRun: options.dryRun,
			onlyInstructions: true,
		});
		for (const file of result.files) {
			if (file.action === "conflict") conflicts.push(file.path);
			else if (file.action !== "unchanged") filesUpdated.push(file.path);
		}
		// ITEM-95: the data dir is where the sessions that operate Letra are opened, so it gets the hooks too.
		const hooks = applyClaudeSessionHooks(dataDir, "install", { dryRun: options.dryRun });
		if (hooks.skipped) conflicts.push(hooks.path);
		else if (hooks.changed) filesUpdated.push(hooks.path);
	}
	return { ok: true, filesUpdated, conflicts };
}

/** ITEM-78: removes the focus.md that an older Letra generated; lists it on a dry run. */
export function removeLegacyFocusFiles(rootPath: string, dryRun: boolean): string[] {
	const candidates = new Set([
		join(resolveWorkspaceRoot(rootPath).workspaceDir, "focus.md"),
		join(getLetraDir(rootPath), "focus.md"),
	]);
	const removed: string[] = [];
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		if (!dryRun) writeGateFor(rootPath).remove(file);
		removed.push(file);
	}
	return removed;
}

export async function syncNow(
	rootPath: string,
	options?: { dryRun?: boolean; skipSitrep?: boolean },
): Promise<{ ok: boolean; filesUpdated: string[]; warnings: string[]; error?: string }> {
	const workflow = loadWorkflow(rootPath);
	if (!workflow) {
		const workflowFile = join(getLetraDir(rootPath), "workflow.json");
		return { ok: false, filesUpdated: [], warnings: [], error: `No workflow found at ${workflowFile}` };
	}

	const warnings: string[] = [];

	const result = regenerateWorkspaceAdapters(rootPath, { dryRun: options?.dryRun });
	// ITEM-78: focus.md is derived and gone; sync removes the one an older version left.
	result.filesUpdated.push(...removeLegacyFocusFiles(rootPath, options?.dryRun === true));
	for (const path of result.conflicts) {
		warnings.push(`Arquivo de autoria humana preservado (sem cabeçalho do Letra): ${path}`);
	}
	return { ok: result.ok, filesUpdated: result.filesUpdated, warnings, error: result.error };
}

/**
 * ITEM-93: opt-in usage hook of Claude Code. Only runs when the user passes
 * `--usage-hook` or `--remove-usage-hook`; plain `letra sync` never gets here.
 */
export function applyUsageHookOption(
	rootPath: string,
	options: { install?: boolean; remove?: boolean; dryRun?: boolean },
): UsageHookResult | null {
	if (!options.install && !options.remove) return null;
	if (options.install && options.remove) throw new Error("Use either --usage-hook or --remove-usage-hook, not both.");
	const project = resolveWorkspaceRoot(rootPath).locationPath;
	return applyUsageHook(project, options.install ? "install" : "remove", { dryRun: options.dryRun });
}

export default function () {
	const cmd = new Command("sync").description("Sync workflow state to all adapters");

	cmd.option("--dry-run", "Show what would be done without writing")
		.option("--usage-hook", "Opt in: add the Claude Code Stop/SubagentStop hook that records real token usage (.claude/settings.json)")
		.option("--remove-usage-hook", "Remove the usage hook previously added by --usage-hook")
		.option("--fix", "Apply reconciliation (default behavior)")
		.action(async (opts: { dryRun?: boolean; fix?: boolean; usageHook?: boolean; removeUsageHook?: boolean }) => {
			const root = resolve(process.cwd());
			const isDryRun = !!opts.dryRun;
			if (opts.usageHook || opts.removeUsageHook) {
				try {
					const hook = applyUsageHookOption(root, { install: opts.usageHook, remove: opts.removeUsageHook, dryRun: isDryRun });
					const verb = opts.usageHook ? "instalado" : "removido";
					console.log(
						hook?.changed
							? chalk.green(`✓ Hook de uso ${isDryRun ? "seria " : ""}${verb}: ${hook.path}`)
							: chalk.gray(`Hook de uso já estava ${opts.usageHook ? "instalado" : "ausente"}: ${hook?.path}`),
					);
				} catch (error) {
					console.log(chalk.red(`✗ ${error instanceof Error ? error.message : String(error)}`));
					process.exitCode = 1;
					return;
				}
			}
			const result = await syncNow(root, { dryRun: isDryRun });

			if (!result.ok) {
				console.log(chalk.red(`✗ Sync failed: ${result.error ?? "unknown error"}`));
				process.exit(1);
			}

			if (result.warnings.length > 0) {
				for (const w of result.warnings) {
					console.log(chalk.yellow(`  ⚠ ${w}`));
				}
			}

			if (isDryRun) {
				console.log(chalk.bold("\n📋 Simulação — dry-run\n"));
				console.log(chalk.gray("  Seriam regenerados:"));
				for (const f of result.filesUpdated) {
					console.log(`  ${chalk.gray("→")} ${f}`);
				}
				return;
			}

			console.log(chalk.green(result.filesUpdated.length ? "✓ Adapters regenerados" : "✓ Adapters já atualizados"));
			for (const f of result.filesUpdated) {
				console.log(`  ${chalk.gray("→")} ${f}`);
			}
		});

	return cmd;
}
