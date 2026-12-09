import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { findWorkspacesForFolder } from "./find.js";
import { getWorkspacesDir } from "./index.js";
import { parseWorkspaceFile, WorkspaceFileError } from "./schema.js";
import { resolveWorkspaceRoot, type WorkspaceResolution } from "./resolver.js";

/** How the workspace of a session was decided. */
export type WorkspaceChoice = "explicit" | "suggested" | "selected";

/** What every answer of the CLI and of the MCP server says about the workspace it used. */
export interface WorkspaceContext {
	id: string | null;
	path: string;
	resolution: WorkspaceChoice;
}

export function readWorkspaceId(workspaceDir: string): string | null {
	try {
		const data = JSON.parse(readFileSync(join(workspaceDir, "workspace.json"), "utf-8")) as { id?: unknown };
		return typeof data.id === "string" ? data.id : null;
	} catch {
		return null;
	}
}

/**
 * --workspace and LETRA_WORKSPACE are explicit. The workspace.json of the folder is a
 * suggestion. The older markers (workflow.json, .letra-link, manifest, .letra/) also
 * come from the folder, so they count as suggested until 130.3 removes them.
 * `selected` (select_workspace) is set by the MCP server, which owns that state.
 */
export function choiceOf(resolution: WorkspaceResolution): WorkspaceChoice {
	if (resolution.type === "selected") return "selected";
	return resolution.type === "flag" || resolution.type === "env" ? "explicit" : "suggested";
}

export function workspaceContextOf(resolution: WorkspaceResolution, choice: WorkspaceChoice = choiceOf(resolution)): WorkspaceContext {
	return { id: readWorkspaceId(resolution.workspaceDir), path: resolution.workspaceDir, resolution: choice };
}

/** The workspace context for the folder `root`. */
export function workspaceContext(root: string = process.cwd()): WorkspaceContext {
	return workspaceContextOf(resolveWorkspaceRoot(resolve(root)));
}

/** What an answer says while the session has no workspace yet (an MCP server waiting for `select_workspace`). */
export interface UnresolvedWorkspace {
	id: null;
	path: null;
	resolution: null;
}
export const UNRESOLVED_WORKSPACE: UnresolvedWorkspace = { id: null, path: null, resolution: null };

/** Adds `workspace` to an answer. Anything that is not a plain object is returned as it is. */
export function withWorkspace<T>(value: T, context: WorkspaceContext | UnresolvedWorkspace): T extends object ? T & { workspace: WorkspaceContext | UnresolvedWorkspace } : T {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value as never;
	// `{ unchanged: true, revision }` is the one-line answer of `--since` (ITEM-47, under 200 characters):
	// it says nothing new, so the workspace the caller already knows is not repeated.
	if ((value as { unchanged?: unknown }).unchanged === true) return value as never;
	// An answer may already carry a `workspace` diagnostic (WORKSPACE_LINK_INVALID): keep its fields.
	const existing = (value as { workspace?: unknown }).workspace;
	const kept = existing !== null && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
	return { ...(value as object), workspace: { ...kept, ...context } } as never;
}

/** `withWorkspace` for the workspace of the folder `root`; if it cannot be told, the answer stays as it is. */
export function withWorkspaceOf<T>(value: T, root: string = process.cwd()): ReturnType<typeof withWorkspace<T>> {
	try {
		return withWorkspace(value, workspaceContext(root));
	} catch {
		return value as never;
	}
}

export interface AmbiguousWorkspace {
	folder: string;
	options: Array<{ id: string; name: string }>;
}

/**
 * A folder that belongs to several workspaces has no workspace of its own. With no
 * --workspace and no LETRA_WORKSPACE, the CLI lists the options and stops before writing.
 */
export function findAmbiguity(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv): AmbiguousWorkspace | null {
	if (env.LETRA_WORKSPACE || argv.includes("--workspace")) return null;
	const { matches } = findWorkspacesForFolder(cwd);
	if (matches.length < 2) return null;
	return { folder: resolve(cwd), options: matches.map((m) => ({ id: m.workspace.id, name: m.workspaceName })) };
}

export function ambiguityMessage(found: AmbiguousWorkspace): string {
	const lines = found.options.map((option) => `  - ${option.name} (${option.id})`);
	return [
		`WORKSPACE_AMBIGUOUS: a pasta ${found.folder} pertence a mais de um workspace:`,
		...lines,
		`Próximo passo: letra <comando> --workspace <nome> (ou letra open <nome>)`,
	].join("\n");
}

export interface WorkspaceListEntry {
	id: string;
	name: string;
	path: string;
	folders: Array<{ name: string; path: string; remote?: string }>;
}

/** Every workspace under ~/.letra/workspaces. An unreadable workspace.json is reported, never fatal. */
export function listWorkspaceEntries(): { workspaces: WorkspaceListEntry[]; errors: Array<{ file: string; field: string; reason: string }> } {
	const result: ReturnType<typeof listWorkspaceEntries> = { workspaces: [], errors: [] };
	const root = getWorkspacesDir();
	if (!existsSync(root)) return result;
	for (const entry of readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
		const file = join(root, entry.name, "workspace.json");
		if (!existsSync(file)) continue;
		try {
			const workspace = parseWorkspaceFile(file);
			result.workspaces.push({ id: workspace.id, name: entry.name, path: join(root, entry.name), folders: workspace.folders });
		} catch (error) {
			if (error instanceof WorkspaceFileError) result.errors.push({ file: error.file, field: error.field, reason: error.reason });
		}
	}
	return result;
}

/** Finds a workspace by id (`ws_…`) or by its directory name. */
export function findWorkspaceByRef(ref: string): WorkspaceListEntry | null {
	const { workspaces } = listWorkspaceEntries();
	return workspaces.find((w) => w.id === ref) ?? workspaces.find((w) => w.name === ref) ?? null;
}
