/**
 * ITEM-95 (spec terminal-nasce-com-o-estado): the Claude Code hooks Letra
 * generates, in `<project>/.claude/settings.local.json`.
 *
 * - SessionStart runs `letra hook session-start`: the state of the work enters the
 *   context of every new or resumed session, with no agent decision involved.
 * - PreToolUse runs `letra hook guard`: direct access to `workflow.json`,
 *   `runs.json`, `operations/` and `identity/keys/` is refused.
 *
 * The file is `settings.local.json`, the personal one that the Git ignores: a
 * hook that calls `letra` must not be imposed on a teammate who does not have it.
 * JSON has no comments, so, as with the usage hook and the MCP JSON configs,
 * ownership is inferred from the shape: a matcher group is Letra's when ALL of
 * its hooks run one of the commands below. Letra rewrites only its own groups;
 * every other key, event and hook of the file is left as it was.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WriteGate } from "../write-gate/index.js";
import { writeGateFor } from "../write-gate/workspace.js";
import { eventGroups, hooksOf, isObject, parseSettings } from "./claude-settings.js";

/** The fallback runs when the CLI is not on the PATH or fails: the session still opens, and says why. */
export const SESSION_START_COMMAND =
	'letra hook session-start || echo "Letra indisponivel (o CLI nao foi encontrado ou falhou): rode letra doctor"';
export const GUARD_COMMAND = "letra hook guard";
export const GUARD_MATCHER = "Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Bash|PowerShell";

const OUR_COMMANDS = new Set([SESSION_START_COMMAND, GUARD_COMMAND]);

const isOurGroup = (group: unknown): boolean =>
	isObject(group) &&
	Array.isArray(group.hooks) &&
	group.hooks.length > 0 &&
	group.hooks.every((hook) => isObject(hook) && typeof hook.command === "string" && OUR_COMMANDS.has(hook.command));

function ourGroups(): Record<"SessionStart" | "PreToolUse", Record<string, unknown>> {
	return {
		SessionStart: { hooks: [{ type: "command", command: SESSION_START_COMMAND }] },
		PreToolUse: { matcher: GUARD_MATCHER, hooks: [{ type: "command", command: GUARD_COMMAND }] },
	};
}

/** Adds (or brings up to date) Letra's groups; the user's own hooks stay where they are. */
export function installSessionHooks(content: string, path: string): string {
	const doc = parseSettings(content, path);
	const hooks = { ...hooksOf(doc, path) };
	for (const [event, group] of Object.entries(ourGroups())) {
		const groups = eventGroups(hooks, event, path);
		hooks[event] = [...groups.filter((existing) => !isOurGroup(existing)), group];
	}
	const next = `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`;
	return next === content ? content : next;
}

/** Takes Letra's groups out and nothing else. */
export function removeSessionHooks(content: string, path: string): string {
	const doc = parseSettings(content, path);
	if (doc.hooks === undefined) return content;
	const hooks = { ...hooksOf(doc, path) };
	let touched = false;
	for (const event of ["SessionStart", "PreToolUse"]) {
		if (hooks[event] === undefined) continue;
		const groups = eventGroups(hooks, event, path);
		const kept = groups.filter((group) => !isOurGroup(group));
		if (kept.length === groups.length) continue;
		touched = true;
		if (kept.length > 0) hooks[event] = kept;
		else delete hooks[event];
	}
	if (!touched) return content;
	const { hooks: _removed, ...rest } = doc;
	const next = Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
	return `${JSON.stringify(next, null, 2)}\n`;
}

export interface SessionHooksResult {
	path: string;
	changed: boolean;
	/** The file could not be rewritten (it is not plain JSON); Letra left it alone. */
	skipped?: string;
}

/** Installs or removes the hooks in `<projectDir>/.claude/settings.local.json`. */
export function applyClaudeSessionHooks(
	projectDir: string,
	mode: "install" | "remove",
	options: { dryRun?: boolean; gate?: WriteGate } = {},
): SessionHooksResult {
	const path = join(projectDir, ".claude", "settings.local.json");
	const exists = existsSync(path);
	if (!exists && mode === "remove") return { path, changed: false };
	const before = exists ? readFileSync(path, "utf8") : "";
	let after: string;
	try {
		after = mode === "install" ? installSessionHooks(before, path) : removeSessionHooks(before, path);
	} catch (error) {
		// The file is the user's: one Letra cannot parse is reported and left untouched.
		return { path, changed: false, skipped: error instanceof Error ? error.message : String(error) };
	}
	if (after === before) return { path, changed: false };
	if (!options.dryRun) (options.gate ?? writeGateFor(projectDir)).replaceFile(path, after);
	return { path, changed: true };
}
