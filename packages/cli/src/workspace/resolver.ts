import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getWorkspacesDir } from "./index.js";
import { getWorkspacePath } from "./index.js";
import { findWorkspacesForFolder } from "./find.js";
import { WorkspaceRequiredError } from "./required.js";

export interface WorkspaceResolution {
	dataDir: string;
	locationPath: string;
	workspaceDir: string;
	targetDir: string;
	workspaceRoot: string;
	/** @deprecated use workspaceRoot */
	projectRoot: string;
	/** `none`: no workspace was named, chosen or registered for the folder; the paths below are empty. */
	type: "none" | "env" | "flag" | "suggested" | "selected";
}

const ENV_KEY = "LETRA_WORKSPACE";

// resolveWorkspaceRoot caches per (selected workspace, folder); clearWorkspaceCache()
// drops it whenever the workspace layout changes (e.g. `letra init`).
const workspaceRootCache = new Map<string, WorkspaceResolution>();

// ITEM-137: the workspace an MCP session picked with `select_workspace`. It outranks the
// folder the process started in, so the cache below is per workspace and not per `cwd`.
let selectedWorkspaceName: string | null = null;

/** Binds this process to a workspace (directory name under ~/.letra/workspaces); null releases it. */
export function selectWorkspaceForProcess(name: string | null): void {
	selectedWorkspaceName = name;
	clearWorkspaceCache();
}

export function selectedWorkspaceOfProcess(): string | null {
	return selectedWorkspaceName;
}
const dataDirCache = new Map<string, string | null>();

function getFlagWorkspace(): string | null {
	const idx = process.argv.indexOf("--workspace");
	if (idx === -1 || idx + 1 >= process.argv.length) return null;
	const val = process.argv[idx + 1];
	if (val.startsWith("--")) return null;
	return val;
}

function getEnvWorkspace(): string | null {
	return process.env[ENV_KEY] ?? null;
}

function resolution(
	input: Omit<WorkspaceResolution, "dataDir" | "locationPath" | "projectRoot">,
): WorkspaceResolution {
	return {
		...input,
		dataDir: input.workspaceDir,
		locationPath: input.targetDir,
		projectRoot: input.workspaceRoot,
	};
}

function none(start: string): WorkspaceResolution {
	return resolution({ workspaceDir: "", targetDir: start, workspaceRoot: "", type: "none" });
}

function existingWorkspace(name: string): string | null {
	const wsDir = getWorkspacePath(name);
	return existsSync(join(wsDir, "workspace.json")) ? wsDir : null;
}

/**
 * Resolve the workspace for the folder `cwd` (or `process.cwd()`).
 *
 * Only four things name a workspace, in this order:
 * 1. the workspace an MCP session selected (`selected`)
 * 2. `--workspace <name>` and LETRA_WORKSPACE (explicit; a name that does not exist is `none`)
 * 3. a folder registered in exactly one workspace.json (`suggested`)
 * 4. otherwise `{ type: "none" }`
 *
 * There is no marker in the folder (workflow.json, link file, manifest, .letra/) that
 * resolves, and nothing is created or searched for in parent directories. Use
 * `requireWorkspaceResolution` where a workspace is mandatory.
 */
export function resolveWorkspaceRoot(cwd?: string): WorkspaceResolution {
	const start = resolve(cwd ?? process.cwd());
	const cacheKey = `${selectedWorkspaceName ?? ""}\u0000${start}`;
	const cached = workspaceRootCache.get(cacheKey);
	if (cached) return cached;

	const result = compute(start);
	workspaceRootCache.set(cacheKey, result);
	return result;
}

function compute(start: string): WorkspaceResolution {
	// What the MCP session picked outranks everything, --workspace included (ITEM-137).
	if (selectedWorkspaceName) {
		const wsDir = existingWorkspace(selectedWorkspaceName);
		if (wsDir) return resolution({ workspaceDir: wsDir, targetDir: start, workspaceRoot: wsDir, type: "selected" });
	}

	const explicit: Array<[string | null, "env" | "flag"]> = [
		[getEnvWorkspace(), "env"],
		[getFlagWorkspace(), "flag"],
	];
	for (const [name, type] of explicit) {
		if (!name) continue;
		const wsDir = existingWorkspace(name);
		if (wsDir) return resolution({ workspaceDir: wsDir, targetDir: start, workspaceRoot: wsDir, type });
	}
	// An explicit name that points nowhere never falls through to another rule.
	if (explicit.some(([name]) => name)) return none(start);

	// A workspace directory itself (a direct child of ~/.letra/workspaces holding workspace.json) is its own
	// workspace: the MCP server and the orchestrator pass it around as their root.
	if (existsSync(join(start, "workspace.json")) && sameDir(dirname(start), getWorkspacesDir())) {
		return resolution({ workspaceDir: start, targetDir: start, workspaceRoot: start, type: "suggested" });
	}

	// ITEM-137: a folder registered in exactly one workspace.json points at that workspace.
	const found = findWorkspacesForFolder(start).matches;
	if (found.length === 1) {
		const wsDir = getWorkspacePath(found[0].workspaceName);
		return resolution({ workspaceDir: wsDir, targetDir: start, workspaceRoot: wsDir, type: "suggested" });
	}
	return none(start);
}

/** Like `resolveWorkspaceRoot`, but throws WorkspaceRequiredError when no workspace resolves. */
export function requireWorkspaceResolution(cwd?: string): WorkspaceResolution {
	const resolved = resolveWorkspaceRoot(cwd);
	if (resolved.type === "none") throw new WorkspaceRequiredError(resolve(cwd ?? process.cwd()));
	return resolved;
}

/**
 * Clear the workspace resolution cache. Call this after any operation that
 * mutates the workspace layout (e.g. `letra init`, `letra folder add`).
 */
export function clearWorkspaceCache(): void {
	workspaceRootCache.clear();
	dataDirCache.clear();
}

/**
 * The data directory (the one with workflow.json, specs/, ...) for `root`, or null.
 * `root` is either a workspace directory itself (it holds workspace.json) or a folder
 * that resolves to a workspace through `resolveWorkspaceRoot`. Nothing is created.
 */
export function resolveDataDir(root: string): string | null {
	const cached = dataDirCache.get(root);
	if (cached !== undefined) return cached;

	let result: string | null = null;
	if (existsSync(join(root, "workspace.json"))) {
		result = root;
	} else {
		const resolved = resolveWorkspaceRoot(root);
		if (resolved.type !== "none") result = resolved.workspaceDir;
	}

	dataDirCache.set(root, result);
	return result;
}

/** The data directory for `root`; throws WorkspaceRequiredError when none resolves. */
export function getLetraDir(root: string): string {
	const dir = resolveDataDir(root);
	if (!dir) throw new WorkspaceRequiredError(resolve(root));
	return dir;
}

/** Resolve the workflow data directory, throwing if no workspace is found. */
export function getDataRoot(root?: string): string {
	return getLetraDir(root ?? process.cwd());
}

/** Get the absolute path to the workflow.json file given a starting root. */
export function getWorkflowPath(root: string): string {
	return join(getLetraDir(root), "workflow.json");
}

export function getSpecsDir(root: string): string {
	return join(getLetraDir(root), "specs");
}

export function getDecisionsDir(root: string): string {
	return join(getLetraDir(root), "decisions");
}

export function getSessionLogPath(root: string): string {
	return join(getLetraDir(root), "session-log.json");
}

export function getHealthRecordPath(root: string): string {
	return join(getLetraDir(root), "health-record.json");
}

export function getConfigPath(root: string): string {
	return join(getLetraDir(root), "letra.config.json");
}

export function isWorkspaceMode(resolution: WorkspaceResolution): boolean {
	return resolution.type !== "none";
}

export async function ensureWorkspaceDir(resolution: WorkspaceResolution): Promise<string> {
	const dir = resolution.workspaceDir;
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

function sameDir(a: string, b: string): boolean {
	const [x, y] = [resolve(a), resolve(b)];
	return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}
