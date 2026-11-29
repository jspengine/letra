import { resolve } from "node:path";
import chalk from "chalk";
import { loadWorkflow } from "./flow-init.js";

// ITEM-11 AC1: `flow import` was removed. Replacing the whole workflow.json
// erased items, claims and decisions without an audit; only export (a read)
// remains here.

export function flowExport(root: string, options?: { minified?: boolean }): void {
	const workflow = loadWorkflow(root);
	if (!workflow) {
		console.log(chalk.yellow("No workflow found"));
		return;
	}
	const json = JSON.stringify(workflow, null, options?.minified ? 0 : 2);
	console.log(json);
}

export function flowExportAction(
	targetPath: string | undefined,
	options?: { minified?: boolean },
): void {
	const root = resolve(process.cwd(), targetPath || ".");
	flowExport(root, options);
}
