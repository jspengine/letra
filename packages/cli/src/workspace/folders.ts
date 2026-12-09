import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getWorkspacePath } from "./index.js";
import { parseWorkspaceFile, type WorkspaceFile, type WorkspaceFolder } from "./schema.js";

function git(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
	} catch {
		return null;
	}
}

/** Real, normalized path (links resolved) with forward-slash-free native separators. */
export function canonicalPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

/** Describes a folder: a path inside a git repository is recorded by the repository root. */
export function describeFolder(path: string): { path: string; remote?: string; isRepository: boolean } {
	const real = canonicalPath(path);
	if (!existsSync(real) || !statSync(real).isDirectory()) {
		throw new Error(`A pasta "${path}" não existe ou não é uma pasta.`);
	}
	const top = git(real, ["rev-parse", "--show-toplevel"]);
	if (!top) return { path: real, isRepository: false };
	const root = canonicalPath(top);
	const remote = git(root, ["remote", "get-url", "origin"]);
	return { path: root, ...(remote ? { remote } : {}), isRepository: true };
}

/** Atomic rewrite: temporary file, then rename, so a failure never leaves a half-written file. */
function writeWorkspaceFile(file: string, content: WorkspaceFile): void {
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`, "utf-8");
		renameSync(tmp, file);
	} catch (error) {
		if (existsSync(tmp)) unlinkSync(tmp);
		throw error;
	}
}

function workspaceFilePath(workspaceName: string): string {
	return join(getWorkspacePath(workspaceName), "workspace.json");
}

function sameFolder(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Adds a folder to the workspace. Never writes anything inside the folder. */
export function addFolder(workspaceName: string, folderPath: string): { workspace: WorkspaceFile; folder: WorkspaceFolder; added: boolean } {
	const file = workspaceFilePath(workspaceName);
	const workspace = parseWorkspaceFile(file);
	const described = describeFolder(folderPath);

	const existing = workspace.folders.find((entry) => sameFolder(canonicalPath(entry.path), described.path));
	if (existing) return { workspace, folder: existing, added: false };

	const base = basename(described.path) || "pasta";
	let name = base;
	for (let n = 2; workspace.folders.some((entry) => entry.name === name); n++) name = `${base}-${n}`;

	const folder: WorkspaceFolder = {
		name,
		path: described.path,
		...(described.remote ? { remote: described.remote } : {}),
	};
	const updated: WorkspaceFile = { ...workspace, folders: [...workspace.folders, folder] };
	writeWorkspaceFile(file, updated);
	return { workspace: updated, folder, added: true };
}

/** Removes a folder by name. */
export function removeFolder(workspaceName: string, folderName: string): { workspace: WorkspaceFile; folder: WorkspaceFolder } {
	const file = workspaceFilePath(workspaceName);
	const workspace = parseWorkspaceFile(file);
	const folder = workspace.folders.find((entry) => entry.name === folderName);
	if (!folder) {
		const known = workspace.folders.map((entry) => entry.name).join(", ") || "nenhuma";
		throw new Error(`Pasta "${folderName}" não está no workspace "${workspaceName}". Pastas: ${known}.`);
	}
	const updated: WorkspaceFile = { ...workspace, folders: workspace.folders.filter((entry) => entry !== folder) };
	writeWorkspaceFile(file, updated);
	return { workspace: updated, folder };
}
