/** ITEM-172: which checkout the gate's commands run in, and what is in it. Read-only. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { findWorkspacesForFolder } from "../workspace/find.js";
import { canonicalPath } from "../workspace/folders.js";
import { createWriteGate } from "../write-gate/index.js";

export interface CheckoutState {
	/** Top level of the git checkout. */
	root: string;
	commit: string;
	/** Null on a detached HEAD. */
	branch: string | null;
	/** Changes without a commit, new files that are not ignored included. */
	dirty: boolean;
	/** Changed files `git status` was told not to show, in part or in full. */
	hidden: string[];
}

/** A caller inside a git hook exports these; they would point git at another repository. */
const GIT_LOCATION_VARIABLES = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
];

function git(cwd: string, args: string[], index?: string): string {
	const env = { ...process.env };
	for (const name of GIT_LOCATION_VARIABLES) delete env[name];
	if (index) env.GIT_INDEX_FILE = index;
	return execFileSync("git", ["--no-optional-locks", ...args], {
		cwd,
		env,
		encoding: "utf-8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});
}

/**
 * Tracked files whose content is not the commit's, read with an index of our own. The
 * checkout's index can be told that a file did not change: `assume-unchanged`,
 * `skip-worktree`, a file system monitor, or an edit that keeps size and dates.
 */
function changedFiles(root: string, commit: string): string[] {
	const gate = createWriteGate({ roots: [tmpdir()] });
	const folder = gate.mkdirExclusive(join(tmpdir(), `letra-index-${randomUUID()}`));
	try {
		const index = join(folder, "index");
		const plain = ["-c", "core.fsmonitor=false", "-c", "core.sparseCheckout=false"];
		git(root, [...plain, "read-tree", commit], index);
		const status = [
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=no",
			"--ignore-submodules=none",
		];
		// Our index is the commit, so every entry is "XY path", never a rename.
		return git(root, [...plain, ...status], index)
			.split("\0")
			.filter(Boolean)
			.map((entry) => entry.slice(3));
	} finally {
		gate.remove(folder, { recursive: true });
	}
}

/** The checkout `dir` is in, or null when it does not exist, has no git or has no commit. */
export function readCheckout(dir: string): CheckoutState | null {
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
		const root = canonicalPath(git(dir, ["rev-parse", "--show-toplevel"]).trim());
		const commit = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
		const name = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
		const status = git(root, [
			"status",
			"--porcelain",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		]);
		const hidden = status.trim() === "" ? changedFiles(root, commit) : [];
		return {
			root,
			commit,
			branch: name === "HEAD" ? null : name,
			dirty: status.trim() !== "" || hidden.length > 0,
			hidden,
		};
	} catch {
		return null;
	}
}

/** True when `dir` is a folder of this workspace, inside one, or a worktree of its repository. */
export function belongsToWorkspace(dir: string, dataDir: string): boolean {
	const name = basename(resolve(dataDir));
	return findWorkspacesForFolder(dir).matches.some((match) => match.workspaceName === name);
}
