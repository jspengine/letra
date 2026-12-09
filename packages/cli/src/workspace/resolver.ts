import { existsSync, mkdirSync, statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute, resolve, dirname, delimiter } from "node:path";
import { getWorkspacePath, detectManifest, ensureLetraDirs } from "./index.js";
import { findWorkspacesForFolder } from "./find.js";

export interface WorkspaceResolution {
	dataDir: string;
	locationPath: string;
	workspaceDir: string;
	targetDir: string;
	workspaceRoot: string;
	/** @deprecated use workspaceRoot */
	projectRoot: string;
	type: "local" | "manifest" | "env" | "flag" | "linked" | "direct" | "suggested";
	errorCode?: "WORKSPACE_LINK_INVALID";
	errorMessage?: string;
	linkPath?: string;
}

const ENV_KEY = "LETRA_WORKSPACE";
/**
 * Directories the upward workspace search never enters, like Git's
 * GIT_CEILING_DIRECTORIES (list separated by the platform path delimiter).
 * The starting directory itself is always examined.
 */
const CEILING_ENV_KEY = "LETRA_CEILING_DIRECTORIES";

function ceilingDirectories(): Set<string> {
	const raw = process.env[CEILING_ENV_KEY];
	if (!raw) return new Set();
	return new Set(
		raw
			.split(delimiter)
			.map((entry) => entry.trim())
			.filter(Boolean)
			.map((entry) => normalizeForCompare(resolve(entry))),
	);
}

function normalizeForCompare(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

/** The home directory is never a project root: its markers are ignored. */
function isHomeDirectory(dir: string): boolean {
	return normalizeForCompare(resolve(dir)) === normalizeForCompare(resolve(homedir()));
}
export const LINK_FILE = ".letra-link";
export const LETRA_FOLDER = ".letra";

// Caches for filesystem hot paths (keyed by absolute directory path).
// resolveWorkspaceRoot caches the upward walk; resolveDataDir caches the
// single-level lookup. Both are invalidated together by clearWorkspaceCache()
// whenever the workspace directory layout is mutated (e.g. `letra migrate`).
const workspaceRootCache = new Map<string, WorkspaceResolution>();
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

function parseLinkTarget(dir: string, target: string): string {
	return isAbsolute(target) ? target : resolve(dir, target);
}

type LinkTarget = {
	path: string;
	target: string;
	dataDir: string;
	valid: boolean;
	errorMessage?: string;
};

function readLinkTarget(dir: string): LinkTarget | null {
	const linkPath = join(dir, LINK_FILE);
	if (!existsSync(linkPath)) return null;
	let content = "";
	try {
		content = readFileSync(linkPath, "utf-8").trim();
	} catch {
		return {
			path: linkPath,
			target: dir,
			dataDir: dir,
			valid: false,
			errorMessage: "link unreadable",
		};
	}
	const target = content.split("\n")[0].trim();
	if (!target)
		return {
			path: linkPath,
			target: dir,
			dataDir: dir,
			valid: false,
			errorMessage: "link is empty",
		};
	const dataPath = parseLinkTarget(dir, target);
	if (!existsSync(dataPath)) {
		return {
			path: linkPath,
			target: dataPath,
			dataDir: dataPath,
			valid: false,
			errorMessage: "link target does not exist",
		};
	}
	const directWorkflow = join(dataPath, "workflow.json");
	const legacyHarnessDir = join(dataPath, LETRA_FOLDER);
	const legacyWorkflow = join(legacyHarnessDir, "workflow.json");
	if (existsSync(directWorkflow)) {
		return { path: linkPath, target: dataPath, dataDir: dataPath, valid: true };
	}
	if (existsSync(legacyWorkflow)) {
		return { path: linkPath, target: dataPath, dataDir: legacyHarnessDir, valid: true };
	}
	return {
		path: linkPath,
		target: dataPath,
		dataDir: dataPath,
		valid: false,
		errorMessage: "link target has no workflow.json",
	};
}

function resolution(
	input: Omit<WorkspaceResolution, "dataDir" | "locationPath" | "projectRoot"> & {
		projectRoot?: string;
	},
): WorkspaceResolution {
	return {
		...input,
		dataDir: input.workspaceDir,
		locationPath: input.targetDir,
		projectRoot: input.projectRoot ?? input.workspaceRoot,
	};
}

/**
 * Resolve the workspace root directory and associated metadata starting from
 * the given `cwd` (or `process.cwd()` if omitted).
 *
 * Resolution order:
 * 1. Environment variable LETRA_WORKSPACE (env mode)
 * 2. --workspace flag (flag mode)
 * 3. Direct data directory containing `workflow.json` (direct mode)
 * 4. `.letra-link` file in the cwd or ancestor directories (linked mode)
 *    - Direct layout: the link target contains `workflow.json` at top level (data dir).
 *    - Legacy externalized layout: the link target contains a `.letra/` subfolder.
 * 5. `letra.manifest.json` in the cwd or ancestors (manifest mode)
 * 6. A `.letra/` directory in the cwd or ancestors (local mode)
 * 7. Fallback: assume the cwd / starting directory is a local workspace
 *    with a `.letra/` folder (even if the folder does not yet exist).
 *
 * @param cwd Optional starting directory; defaults to process.cwd()
 * @returns a non-null WorkspaceResolution (fallback never returns null)
 */
export function resolveWorkspaceRoot(cwd?: string): WorkspaceResolution {
	const start = resolve(cwd ?? process.cwd());
	if (workspaceRootCache.has(start)) return workspaceRootCache.get(start)!;

	// ITEM-137: a folder registered in exactly one workspace.json points at that workspace
	// (130.1 `folders`). An explicit --workspace or LETRA_WORKSPACE always wins.
	if (!getEnvWorkspace() && !getFlagWorkspace()) {
		const found = findWorkspacesForFolder(start).matches;
		if (found.length === 1) {
			const wsDir = getWorkspacePath(found[0].workspaceName);
			const suggested = resolution({ workspaceDir: wsDir, targetDir: start, workspaceRoot: dirname(wsDir), type: "suggested" });
			workspaceRootCache.set(start, suggested);
			return suggested;
		}
	}

	let dir = start;
	const originalCwd = start; // targetDir is the directory resolution started from
	const ceilings = ceilingDirectories();

	const result = (function walk(): WorkspaceResolution {
		while (dir) {
			if (dir !== start && ceilings.has(normalizeForCompare(dir))) break;
			// 1. Environment variable
			const envWs = getEnvWorkspace();
			if (envWs) {
				const wsDir = getWorkspacePath(envWs);
				if (existsSync(join(wsDir, "workspace.json"))) {
					const workspaceRoot = dirname(wsDir);
					return resolution({
						workspaceDir: wsDir,
						targetDir: originalCwd,
						workspaceRoot,
						type: "env",
					});
				}
			}

			// 2. Flag --workspace
			const flagWs = getFlagWorkspace();
			if (flagWs) {
				const wsDir = getWorkspacePath(flagWs);
				if (existsSync(join(wsDir, "workspace.json"))) {
					const workspaceRoot = dirname(wsDir);
					return resolution({
						workspaceDir: wsDir,
						targetDir: originalCwd,
						workspaceRoot,
						type: "flag",
					});
				}
			}

			// The home directory holds Letra's global data, never a project:
			// a stray ~/.letra-link, manifest or workflow.json there would
			// capture every directory below home (including the OS temp dir on
			// Windows). Only reached while walking up; an explicit start is kept.
			if (dir !== start && isHomeDirectory(dir)) {
				const parent = dirname(dir);
				if (parent === dir) break;
				dir = parent;
				continue;
			}

			// 3. Direct data directory
			if (existsSync(join(dir, "workflow.json"))) {
				return resolution({
					workspaceDir: dir,
					targetDir: originalCwd,
					workspaceRoot: dir,
					type: "direct",
				});
			}

			// 4. .letra-link (externalized data)
			const linked = readLinkTarget(dir);
			if (linked) {
				return resolution({
					workspaceDir: linked.dataDir,
					targetDir: originalCwd,
					workspaceRoot: linked.target,
					type: "linked",
					errorCode: linked.valid ? undefined : "WORKSPACE_LINK_INVALID",
					errorMessage: linked.errorMessage,
					linkPath: linked.path,
				});
			}

			// 5. Manifest mode
			const manifest = detectManifest(dir);
			if (manifest) {
				const workspaceRoot = dirname(manifest.path);
				return resolution({
					workspaceDir: join(workspaceRoot, LETRA_FOLDER),
					targetDir: originalCwd,
					workspaceRoot,
					type: "manifest",
				});
			}

			// 6. Local layout: dir contains a .letra/ subfolder
			const localLetra = join(dir, LETRA_FOLDER);
			if (resolve(localLetra) === resolve(homedir(), LETRA_FOLDER)) {
				dir = dirname(dir);
				continue;
			}
			if (existsSync(localLetra) && statSync(localLetra).isDirectory()) {
				return resolution({
					workspaceDir: localLetra,
					targetDir: originalCwd,
					workspaceRoot: dir,
					type: "local",
				});
			}

			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}

		// 6. Fallback
		return resolution({
			workspaceDir: join(originalCwd, LETRA_FOLDER),
			targetDir: originalCwd,
			workspaceRoot: originalCwd,
			type: "local",
		});
	})();

	workspaceRootCache.set(start, result);
	return result;
}

/**
 * Clear the workspace resolution cache. Call this after any operation that
 * mutates the workspace directory layout (e.g. `letra migrate`, `letra init`).
 */
export function clearWorkspaceCache(): void {
	workspaceRootCache.clear();
	dataDirCache.clear();
}

/**
 * Resolve the effective workspace data directory (the directory that contains
 * workflow.json, specs/, etc.) given a starting root — **without**
 * walking up the filesystem tree, so initialization and explicit paths behave
 * deterministically.
 *
 * Resolution order (all at the `root` level only):
 * 1. If `root` contains `workflow.json` at its top level → `root` (direct/externalized).
 * 2. If `root` contains a `.letra-link` → read it and resolve the target
 *    (direct or legacy-nested layout).
 * 3. If `root` contains a `.letra/` subfolder → join(root, folder) (legacy).
 * 4. Otherwise → null.
 */
export function resolveDataDir(root: string): string | null {
	const cached = dataDirCache.get(root);
	if (cached !== undefined) return cached;

	let result: string | null = null;
	// ... (direct link local) ...

	// 1. Direct layout: root itself is the data directory
	if (existsSync(join(root, "workflow.json"))) {
		result = root;
	}

	// 2. Single-level .letra-link at root (externalized)
	if (result === null) {
		const linked = readLinkTarget(root);
		if (linked?.valid) {
			result = linked.dataDir;
		}
	}

	// 3. Legacy local layout: root contains a .letra/ subfolder
	if (result === null) {
		const localLetra = join(root, LETRA_FOLDER);
		if (existsSync(localLetra) && statSync(localLetra).isDirectory()) {
			result = localLetra;
		}
	}

	dataDirCache.set(root, result);
	return result;
}

/**
 * Always returns a usable data directory string (never null).
 * Falls back to `join(root, ".letra")` as a last resort so that workspace
 * initialization flows (which pass a not-yet-existing directory) can proceed.
 */
export function getLetraDir(root: string): string {
	const direct = resolveDataDir(root);
	if (direct) return direct;
	try {
		return resolveWorkspaceRoot(root).workspaceDir;
	} catch {
		return join(root, LETRA_FOLDER);
	}
}

/**
 * Resolve the workflow data directory, throwing if no workspace is found.
 */
export function getDataRoot(root?: string): string {
	const dir = resolveDataDir(root ?? process.cwd());
	if (!dir) {
		throw new Error(
			`No Letra workspace found from "${root ?? process.cwd()}". Ensure you are inside a workspace with a .letra-link or .letra directory, or run 'letra init'.`,
		);
	}
	return dir;
}

/**
 * Get the absolute path to the workflow.json file given a starting root.
 */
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
	return (
		resolution.type === "linked" ||
		resolution.type === "env" ||
		resolution.type === "flag" ||
		resolution.type === "suggested" ||
		resolution.type === "direct"
	);
}

export function isLinkedMode(resolution: WorkspaceResolution): boolean {
	return resolution.type === "linked";
}

export async function ensureWorkspaceDir(resolution: WorkspaceResolution): Promise<string> {
	const dir = resolution.workspaceDir;
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}
