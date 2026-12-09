import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { canonicalPath } from "./folders.js";
import { getWorkspacesDir } from "./index.js";
import { parseWorkspaceFile, WorkspaceFileError, type WorkspaceFile, type WorkspaceFolder } from "./schema.js";
import { execFileSync } from "node:child_process";

export interface WorkspaceMatch {
	/** Directory name under `~/.letra/workspaces`. */
	workspaceName: string;
	workspace: WorkspaceFile;
	folder: WorkspaceFolder;
	via: "self" | "subfolder" | "worktree";
}

export interface WorkspaceSearch {
	matches: WorkspaceMatch[];
	/** Workspaces whose `workspace.json` could not be read: reported, never fatal. */
	errors: WorkspaceFileError[];
}

function fold(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function isInside(child: string, parent: string): boolean {
	const c = fold(child);
	const p = fold(parent);
	return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** Main repository root of the worktree at `dir`, or null when `dir` is not in a git checkout. */
function mainRepositoryRoot(dir: string): string | null {
	try {
		const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
			cwd: dir,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (!common) return null;
		const gitDir = canonicalPath(common);
		// `<repo>/.git` for a normal repository; the parent is the working tree root.
		return /[\\/]\.git$/.test(gitDir) ? canonicalPath(join(gitDir, "..")) : null;
	} catch {
		return null;
	}
}

/**
 * Finds every workspace that contains `dir`: the folder itself, a subfolder, or a worktree
 * whose `git rev-parse --git-common-dir` points at a registered repository.
 * Read-only: nothing is written anywhere.
 */
export function findWorkspacesForFolder(dir: string): WorkspaceSearch {
	const target = canonicalPath(dir);
	let mainRoot: string | null | undefined;
	const result: WorkspaceSearch = { matches: [], errors: [] };
	const root = getWorkspacesDir();
	if (!existsSync(root)) return result;

	const names = readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	for (const workspaceName of names) {
		const file = join(root, workspaceName, "workspace.json");
		if (!existsSync(file)) continue;
		let workspace: WorkspaceFile;
		try {
			workspace = parseWorkspaceFile(file);
		} catch (error) {
			if (error instanceof WorkspaceFileError) result.errors.push(error);
			continue;
		}
		for (const folder of workspace.folders) {
			const folderPath = canonicalPath(folder.path);
			let via: WorkspaceMatch["via"] | null = null;
			if (fold(target) === fold(folderPath)) via = "self";
			else if (isInside(target, folderPath)) via = "subfolder";
			else {
				// git runs only when some workspace actually has folders to compare with.
				if (mainRoot === undefined) mainRoot = mainRepositoryRoot(target);
				if (mainRoot && fold(mainRoot) === fold(folderPath)) via = "worktree";
			}
			if (via) {
				result.matches.push({ workspaceName, workspace, folder, via });
				break; // one match per workspace
			}
		}
	}
	return result;
}
