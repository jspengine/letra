/**
 * ITEM-127 (spec adaptador-cursor): the Cursor hook that keeps an agent out of
 * Letra's state files, the counterpart of the Claude Code PreToolUse guard.
 *
 * `.cursor/hooks.json` belongs to the person; Letra manages only its own entry
 * under `beforeShellExecution` (recognised by its command) and keeps the rest.
 */

export const CURSOR_GUARD_COMMAND = "letra hook guard --format cursor";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isLetraEntry = (entry: unknown): boolean =>
	isObject(entry) &&
	typeof entry.command === "string" &&
	entry.command.startsWith("letra hook guard");

/** The `.cursor/hooks.json` content with Letra's guard entry in it, everything else untouched. */
export function mergeCursorHooks(content: string, path: string): string {
	let doc: unknown = {};
	if (content.trim().length > 0) {
		try {
			doc = JSON.parse(content);
		} catch {
			throw new Error(`"${path}" is not plain JSON; Letra will not rewrite it.`);
		}
	}
	if (!isObject(doc)) throw new Error(`"${path}" must contain a JSON object.`);
	const hooks = doc.hooks ?? {};
	if (!isObject(hooks)) throw new Error(`"${path}" has a "hooks" field that is not an object.`);
	const existing = hooks.beforeShellExecution ?? [];
	if (!Array.isArray(existing))
		throw new Error(`"${path}" has a "beforeShellExecution" field that is not a list.`);
	const others = existing.filter((entry) => !isLetraEntry(entry));
	const next = {
		...doc,
		version: doc.version ?? 1,
		hooks: { ...hooks, beforeShellExecution: [...others, { command: CURSOR_GUARD_COMMAND }] },
	};
	return `${JSON.stringify(next, null, 2)}\n`;
}
