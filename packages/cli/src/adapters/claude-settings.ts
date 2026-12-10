/**
 * Opt-in usage hook in `.claude/settings.json` (ITEM-93).
 *
 * `letra sync --usage-hook` adds a `Stop` and a `SubagentStop` hook whose
 * command is `letra log usage`; `letra sync --remove-usage-hook` takes it out.
 * Plain `letra sync` never calls this module.
 *
 * JSON has no comments, so, like the MCP JSON configs, ownership is inferred
 * from the shape: a matcher group is Letra's when ALL its hooks run exactly
 * USAGE_HOOK_COMMAND. Letra adds its own group and removes only such groups;
 * every other key, event and hook of the file is left as it was.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WriteGate } from "../write-gate/index.js";
import { writeGateFor } from "../write-gate/workspace.js";

export const USAGE_HOOK_COMMAND = "letra log usage";
export const USAGE_HOOK_EVENTS = ["Stop", "SubagentStop"] as const;

export type JsonObject = Record<string, unknown>;

export const isObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isOurGroup = (group: unknown): boolean =>
	isObject(group) &&
	Array.isArray(group.hooks) &&
	group.hooks.length > 0 &&
	group.hooks.every((hook) => isObject(hook) && hook.command === USAGE_HOOK_COMMAND);

export function parseSettings(content: string, path: string): JsonObject {
	if (content.trim().length === 0) return {};
	let doc: unknown;
	try {
		doc = JSON.parse(content);
	} catch {
		throw new Error(
			`"${path}" is not plain JSON (comments are not supported); Letra will not rewrite it.`,
		);
	}
	if (!isObject(doc)) throw new Error(`"${path}" must contain a JSON object.`);
	return doc;
}

export function hooksOf(doc: JsonObject, path: string): JsonObject {
	const hooks = doc.hooks ?? {};
	if (!isObject(hooks)) throw new Error(`"${path}" has a "hooks" field that is not an object.`);
	return hooks;
}

export function eventGroups(hooks: JsonObject, event: string, path: string): unknown[] {
	const groups = hooks[event] ?? [];
	if (!Array.isArray(groups))
		throw new Error(`"${path}" has hooks.${event} that is not an array.`);
	return groups;
}

export function installUsageHook(content: string, path: string): string {
	const doc = parseSettings(content, path);
	const hooks = { ...hooksOf(doc, path) };
	let added = false;
	for (const event of USAGE_HOOK_EVENTS) {
		const groups = eventGroups(hooks, event, path);
		if (groups.some(isOurGroup)) continue;
		hooks[event] = [...groups, { hooks: [{ type: "command", command: USAGE_HOOK_COMMAND }] }];
		added = true;
	}
	if (!added) return content;
	return `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`;
}

export function removeUsageHook(content: string, path: string): string {
	const doc = parseSettings(content, path);
	if (doc.hooks === undefined) return content;
	const hooks = { ...hooksOf(doc, path) };
	let touched = false;
	for (const event of USAGE_HOOK_EVENTS) {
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

export interface UsageHookResult {
	path: string;
	changed: boolean;
}

/** Installs or removes the hook in `<projectDir>/.claude/settings.json`. */
export function applyUsageHook(
	projectDir: string,
	mode: "install" | "remove",
	options: { dryRun?: boolean; gate?: WriteGate } = {},
): UsageHookResult {
	const path = join(projectDir, ".claude", "settings.json");
	const exists = existsSync(path);
	if (!exists && mode === "remove") return { path, changed: false };
	const before = exists ? readFileSync(path, "utf8") : "";
	const after =
		mode === "install" ? installUsageHook(before, path) : removeUsageHook(before, path);
	if (after === before) return { path, changed: false };
	if (!options.dryRun) (options.gate ?? writeGateFor(projectDir)).replaceFile(path, after);
	return { path, changed: true };
}
