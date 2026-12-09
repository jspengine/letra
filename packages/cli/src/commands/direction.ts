import { resolve } from "node:path";
import type { AgentDirectionSnapshot } from "@letra/types";
import { Command } from "commander";
import { leanDirection } from "../agent-direction/lean.js";
import { answerSince, INVALID_SINCE, invalidSinceMessage, isRevision } from "../agent-direction/since.js";
import { presentForSession, resolveSessionExecutor } from "../identity/session-executor.js";
import { withWorkspaceOf } from "../workspace/entry.js";

export type DirectionScope = "run" | "item" | "workspace";

/**
 * ITEM-29/39 AC4: which direction this is. Only "run" and "item" revisions
 * are accepted by item operations; a workspace revision is not.
 */
export function directionScope(direction: AgentDirectionSnapshot, itemId?: string): DirectionScope {
	if (direction.assignment?.status === "assigned") return "run";
	if (itemId || direction.item) return "item";
	return "workspace";
}

export const WORKSPACE_SCOPE_WARNING = {
	code: "DIRECTION_SCOPE_WORKSPACE",
	message:
		"Esta é a direção do workspace. Operações de item comparam a direção do item ou da Run: use letra direction --item <ITEM-ID> --json (ou --run <RUN-ID>).",
};

export function withDirectionScope(direction: AgentDirectionSnapshot, itemId?: string) {
	const scope = directionScope(direction, itemId);
	return {
		...direction,
		scope,
		warnings:
			scope === "workspace"
				? [...direction.warnings, WORKSPACE_SCOPE_WARNING]
				: direction.warnings,
	};
}

/**
 * ITEM-46: the JSON `letra direction --json` prints. The lean form is the
 * default; `--full` is the whole direction, for scripts. Both carry the same
 * revision: the lean form is a projection of the full one.
 */
export function directionJson(
	root: string,
	direction: ReturnType<typeof withDirectionScope>,
	full: boolean,
): string {
	return `${JSON.stringify(withWorkspaceOf(full ? direction : leanDirection(direction, root), root), null, 2)}\n`;
}

/**
 * ITEM-47: what `letra direction --since <revision>` prints. Unchanged is one short
 * line; changed is the direction the caller would get without `--since`, marked.
 */
export function directionSinceJson(
	root: string,
	direction: ReturnType<typeof withDirectionScope>,
	since: string,
	full = false,
): string {
	const answer = answerSince(direction, full ? direction : leanDirection(direction, root), since);
	const stamped = withWorkspaceOf(answer, root);
	return "unchanged" in answer ? `${JSON.stringify(stamped)}
` : `${JSON.stringify(stamped, null, 2)}
`;
}

const TEXT_LINE_LIMIT = 10;
const TEXT_AC_LIMIT = 120;

/** ITEM-46 AC7: the readable form, at most `TEXT_LINE_LIMIT` lines. */
export function directionText(
	root: string,
	direction: ReturnType<typeof withDirectionScope>,
): string[] {
	const lean = leanDirection(direction, root);
	const pending = direction.pendingAC;
	const description = pending?.description ?? "";
	// The selection command resolves an ambiguity, so it comes first; then the
	// direction's principal command (ITEM-45), which carries the executor,
	// capability and revision; the first command of the stage only as a last
	// resort, because for an unclaimed item it is a `letra ac done` that is refused.
	const nextCommand =
		lean.assignment?.nextCommand ??
		direction.nextCommand ??
		direction.commands[0]?.command ??
		(direction.scope === "workspace" ? "letra direction --item <ITEM-ID> --json" : "none");
	const lines = [
		`Mode: ${direction.mode} | Scope: ${direction.scope}`,
		`Item: ${direction.item ? `${direction.item.id} (stage ${direction.item.stage})` : "none"}`,
		`Role: ${direction.roleIds.length ? direction.roleIds.join(", ") : "none"}`,
		`Pending AC: ${pending ? `${pending.id} - ${description.length > TEXT_AC_LIMIT ? `${description.slice(0, TEXT_AC_LIMIT - 1)}…` : description}` : "none"}`,
		`Revision: ${direction.revision}`,
		`Next command: ${nextCommand}`,
	];
	const warnings = direction.warnings.map((warning) => warning.code);
	if (warnings.length)
		lines.push(
			`Warnings: ${warnings.slice(0, 4).join(", ")}${warnings.length > 4 ? ` (+${warnings.length - 4})` : ""}`,
		);
	if (direction.scope === "workspace") lines.push(WORKSPACE_SCOPE_WARNING.message);
	lines.push("Use --json for the lean contract, --json --full for operations and gates.");
	return lines.slice(0, TEXT_LINE_LIMIT);
}

export default function directionCommand(): Command {
	return new Command("direction")
		.description("Read the current harness direction through the degraded CLI fallback")
		.option("--json", "Output the lean structured direction (static parts by reference)")
		.option("--full", "With --json: the complete direction, operations and gates included")
		.option("--run <run-id>", "Select a canonical execution Run")
		.option("--item <item-id>", "Select an explicitly authorized item when no Run is selected")
		.option("--executor <executor-id>", "Bind Run selection to an executor identity")
		.option(
			"--since <revision>",
			"Answer { unchanged: true, revision, scope } when <revision> is the current one; otherwise the direction, marked changed (always JSON)",
		)
		.action(
			async (options: {
				json?: boolean;
				full?: boolean;
				run?: string;
				item?: string;
				executor?: string;
				since?: string;
			}) => {
				if (options.since !== undefined && !isRevision(options.since)) {
					process.stderr.write(`${INVALID_SINCE}: ${invalidSinceMessage(options.since)}\n`);
					process.exitCode = 1;
					return;
				}
				const { resolveFallbackDirection } = await import("../agent-direction/fallback.js");
				const root = resolve(process.cwd());
const direction = presentForSession(
	withDirectionScope(
		resolveFallbackDirection(root, {
			runId: options.run,
			itemId: options.item,
			executorId: options.executor,
		}),
		options.item,
	),
	// ITEM-96: the session that asks reads its own executor in the suggested commands.
	resolveSessionExecutor()?.id,
);
				if (options.since !== undefined) {
					process.stdout.write(directionSinceJson(root, direction, options.since, options.full === true));
					return;
				}
				if (options.json) {
					process.stdout.write(directionJson(root, direction, options.full === true));
					return;
				}
				for (const line of directionText(root, direction)) console.log(line);
			},
		);
}
