/**
 * ITEM-27 (spec instrucoes-do-agente-em-todo-lugar): the one orientation every
 * agent receives, wherever it is loaded.
 *
 * The same pieces feed the stable bootstrap of AGENTS.md (and the CLAUDE.md that
 * imports it), the Codex instructions and skill, and the `instructions` field of
 * the MCP server. None of those writes its own version, so the guidance cannot
 * drift between a session opened in the data dir, in a project location, or
 * through the MCP alone.
 *
 * It is task-free on purpose (ITEM-19): no item, stage, role or workspace name.
 * What to do next always comes from the live direction.
 */
import { REFUSAL_RULE_LINES, refusalRuleSection } from "./refusal-rule.js";

export const BOOTSTRAP_TITLE = "# Letra Agent Bootstrap";

export const BOOTSTRAP_INTRO =
	"Use the live execution contract for every task; this file contains no task assignment.";

/** The numbered steps of the stable bootstrap, in order. */
export const BOOTSTRAP_STEPS: readonly string[] = [
	"1. Query `get_direction` or run `letra direction --json` before acting. To act on an item, read `letra direction --item <ITEM-ID> --json` (or `--run <RUN-ID>`): its revision is the one the operations compare.",
	"2. Follow only the selected Run. If assignment is unassigned or selection-required, acquire or select a Run explicitly.",
	"3. Load only references listed by the direction and verify their SHA-256 values.",
	"4. Include the current direction revision and an explicit target on every mutation.",
	"5. Report evidence and completion through the Letra operation contract: the MCP tool of the same name, with the CLI only as the fallback.",
	"6. To resume work, run `letra resume`: items in progress, pending AC, last handoff and the next command, in about 1,500 characters.",
	"7. Before concluding, re-check the direction cheaply: `letra direction --item <ITEM-ID> --since <revision>` (or `get_direction` with `since`) answers `unchanged` in about 120 characters when nothing changed.",
];

/** Tool schemas that a client may defer: without them the agent cannot even ask. */
export const DEFERRED_TOOLS_LINE =
	"If your client defers MCP tools, load `get_direction` and `get_active_spec` before anything else.";

/** The state of the work is the direction. Files in the workspace are projections. */
export const NO_STATE_FILES_LINE =
	"The state of the work is the direction, never a file: do not read `workflow.json`, `runs.json` or any generated or cached file to learn where the work stands. Outside the direction and the references it lists, no file at the root of the workspace is a source of state.";

/**
 * ITEM-97 AC7: one canonical channel. The MCP tools do the operations; the CLI says the
 * same thing in the same words, but only as the degraded path when MCP is not available.
 */
export const CHANNEL_LINE =
	"The MCP tools are the canonical channel for every operation. `letra flow ...` and `letra operation ...` are the fallback, for when MCP is unavailable; each operation has one path (the MCP tool of the same name), and the refusal tells you the fallback command.";

export const NO_AUTHORITY_LINE =
	"Workspace attention, generated prompts, and cached snapshots do not grant execution authority.";

/** The stable bootstrap of AGENTS.md. Task-free and the same for every tool. */
export function stableBootstrapText(): string {
	return [
		BOOTSTRAP_TITLE,
		"",
		BOOTSTRAP_INTRO,
		"",
		...BOOTSTRAP_STEPS,
		"",
		DEFERRED_TOOLS_LINE,
		CHANNEL_LINE,
		NO_STATE_FILES_LINE,
		"",
		NO_AUTHORITY_LINE,
		"",
		refusalRuleSection(2),
	].join("\n");
}

/** The import line of CLAUDE.md: Claude Code follows `@file` imports. */
export const CLAUDE_IMPORT_LINE = "@AGENTS.md";

/** What a file that only imports AGENTS.md carries (CLAUDE.md). */
export function claudeImportText(): string {
	return `${CLAUDE_IMPORT_LINE}\n`;
}

/**
 * The `instructions` the MCP server sends on connect. It reaches an agent that
 * read no file at all, so it carries the same orientation in a few lines.
 */
export function mcpServerInstructions(): string {
	const humanRequired = REFUSAL_RULE_LINES.find((line) => line.includes("`humanRequired: true`"));
	const nextCommand = REFUSAL_RULE_LINES.find((line) => line.includes("`humanRequired: false`"));
	return [
		"Letra holds the live direction of the work. Start from it, never from a file.",
		"",
		`1. ${DEFERRED_TOOLS_LINE.replace(/^If your client defers MCP tools, /, "If these tools are deferred in your client, ")}`,
		"2. Call `get_direction` first. To act on an item pass `itemId`; its revision is the one the operations compare.",
		"3. To resume work, run `letra resume`. These MCP tools are the canonical channel; `letra flow` and `letra operation` are only the fallback when MCP is unavailable.",
		"4. Before concluding, call `get_direction` with `since` set to the revision you hold: it answers `unchanged` when nothing changed.",
		"5. When an operation is refused:",
		nextCommand ? `   ${nextCommand}` : "",
		humanRequired ? `   ${humanRequired}` : "",
		`6. ${NO_STATE_FILES_LINE} Do not read Letra source code to find the next step.`,
	]
		.filter((line, index, all) => line !== "" || all[index - 1] !== "")
		.join("\n");
}
