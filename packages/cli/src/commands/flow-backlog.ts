import { resolve } from "node:path";
import chalk from "chalk";
import { type Workflow, loadWorkflow } from "./flow-init.js";
import { resolveDirection } from "../agent-direction/service.js";
import { createItemOperation, effectiveItemActionPolicy } from "../domain-operations/service.js";
import { resolveCliActor, resolveCliOnBehalfOf } from "../identity/agent-runtime.js";
import { presenceProofFor } from "../identity/policy-presence.js";
import { itemActionPresenceDetails, PRESENCE_OPERATIONS } from "../workflow-policy/policy.js";

function workflowExists(root: string): Workflow | null {
	return loadWorkflow(root);
}

export async function backlogAdd(root: string, description: string, spec?: string, requestedId?: string): Promise<void> {
	if (!description) {
		console.log(chalk.red("Description is required"));
		process.exit(1);
	}

	const workflow = workflowExists(root);
	if (!workflow) {
		console.log(chalk.red("No workflow found. Run 'letra flow init --quick' first"));
		process.exit(1);
	}

	if (workflow.stages.length === 0) {
		console.log(chalk.red("Workflow has no stages defined"));
		process.exit(1);
	}

	const direction = resolveDirection(root);
	// ITEM-69: the workflow's `create` policy decides; the CLI asks the person
	// to confirm only where it declares `presence: required`.
	const actor = resolveCliActor(root);
	const onBehalfOf = resolveCliOnBehalfOf(root, actor);
	const proof = await presenceProofFor(root, { actor, onBehalfOf }, effectiveItemActionPolicy(root, { action: "create" }), PRESENCE_OPERATIONS.create, itemActionPresenceDetails({ itemId: requestedId ?? null, stage: null, expectedRevision: direction.revision }), { summary: `Criar o item "${description}".`, expected: "criar" });
	const operation = await createItemOperation(root, {
		id: requestedId,
		description,
		spec,
		expectedRevision: direction.revision,
		reason: "Criação de item pelo backlog da CLI.",
		actor,
		onBehalfOf,
		proof,
	});
	if (operation.outcome !== "accepted") {
		console.log(chalk.red(`  ${operation.reasonCode}: ${operation.reason}`));
		return;
	}
	const created = operation.createdItem;
	console.log(`  ${chalk.green("✓")} Item ${chalk.cyan(created?.id ?? requestedId ?? "criado")} added to ${chalk.cyan(workflow.stages[0].name)}`);
}

export interface BacklogListOptions {
	wide?: boolean;
	json?: boolean;
	stage?: string;
	open?: boolean;
}

function wrapDescription(description: string, width: number): string[] {
	const lines: string[] = [];
	for (const paragraph of description.split(/\r?\n/)) {
		const characters = Array.from(paragraph);
		while (characters.length > width) {
			let end = width;
			if (!/\s/u.test(characters[width])) {
				for (let index = width - 1; index >= 0; index--) {
					if (/\s/u.test(characters[index])) {
						end = index + 1;
						break;
					}
				}
			}
			lines.push(characters.splice(0, end).join(""));
		}
		lines.push(characters.join(""));
	}
	return lines;
}

export function backlogList(root: string, options: BacklogListOptions = {}): void {
	const workflow = workflowExists(root);
	if (!workflow) {
		console.log(
			options.json
				? "[]"
				: chalk.yellow("No workflow found. Run 'letra flow init --quick' first"),
		);
		return;
	}

	const finalStages = new Set(
		workflow.stages.filter((stage) => stage.zone === "done").map((stage) => stage.id),
	);
	const items = workflow.items.filter(
		(item) =>
			(!options.stage || item.stage === options.stage) &&
			(!options.open ||
				(!finalStages.has(item.stage) && !item.description.includes("[ARCHIVED]"))),
	);
	const now = Date.now();
	const rows = items.map((item) => ({
		id: item.id,
		description: item.description,
		stage: item.stage,
		spec: item.spec ?? null,
		age: Math.floor((now - new Date(item.createdAt).getTime()) / 86_400_000),
	}));
	if (options.json) {
		console.log(JSON.stringify(rows, null, 2));
		return;
	}
	if (rows.length === 0) {
		console.log(chalk.yellow("No items in backlog"));
		return;
	}

	const stageNames = new Map(workflow.stages.map((stage) => [stage.id, stage.name]));
	const width = Math.max(1, (process.stdout.columns || 80) - 2);
	console.log("");
	for (const [index, item] of rows.entries()) {
		const claimIcon = items[index].claimedBy ? "\u{1f916} " : "";
		const age = item.age === 0 ? "today" : `${item.age}d`;
		console.log(
			`  ${chalk.cyan(item.id)} ${claimIcon}| ${chalk.yellow(stageNames.get(item.stage) ?? item.stage)} | ${chalk.gray(age)}`,
		);
		const lines = options.wide
			? [item.description.replace(/\r?\n/g, " ")]
			: wrapDescription(item.description, width);
		for (const line of lines) console.log(`  ${line}`);
	}
	console.log("");
}

export function backlogActionAdd(
	targetPath: string | undefined,
	description: string,
	spec?: string,
	requestedId?: string,
): Promise<void> {
	const root = resolve(process.cwd(), targetPath || ".");
	return backlogAdd(root, description, spec, requestedId);
}

export function backlogActionList(
	targetPath: string | undefined,
	options: BacklogListOptions = {},
): void {
	const root = resolve(process.cwd(), targetPath || ".");
	backlogList(root, options);
}
