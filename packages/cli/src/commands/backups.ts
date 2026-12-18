import { resolve } from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import {
	DEFAULT_BACKUP_RETENTION,
	pruneWorkflowBackups,
} from "../storage/files/workflow-backups.js";

export default function backupsCommand(): Command {
	const cmd = new Command("backups").description("Workflow backups kept in the workspace");

	cmd.command("prune")
		.description("Remove all but the newest workflow backups (never runs on its own)")
		.option(
			"--keep <count>",
			"Number of newest backups to keep",
			String(DEFAULT_BACKUP_RETENTION),
		)
		.option("--dry-run", "List what would remain and what would be removed, and delete nothing")
		.action((options: { keep: string; dryRun?: boolean }) => {
			const root = resolve(process.cwd());
			const result = pruneWorkflowBackups(root, {
				keep: Number.parseInt(options.keep, 10),
				dryRun: options.dryRun,
			});
			const verb = result.dryRun ? "would be removed" : "removed";
			console.log(
				chalk.green(
					`${result.dryRun ? "[dry-run] " : ""}${result.directory}: ${result.removed.length} backup(s) ${verb}, ${result.kept.length} kept (newest ${result.keep}).`,
				),
			);
			if (result.dryRun) {
				for (const name of result.removed) console.log(`  remove ${name}`);
				for (const name of result.kept) console.log(`  keep   ${name}`);
			}
		});

	return cmd;
}
