/**
 * ITEM-139: the gates the commands use. The roots of a workspace are its directory and
 * the folders of its `workspace.json`; nothing else is writable.
 */
import { join } from "node:path";
import { getLetraDir } from "../workspace/resolver.js";
import { parseWorkspaceFile } from "../workspace/schema.js";
import { createWriteGate, type WriteGate } from "./index.js";

/** The folders `workspace.json` registers; none when the file is missing or invalid. */
function registeredFolders(workspaceDir: string): string[] {
	try {
		return parseWorkspaceFile(join(workspaceDir, "workspace.json")).folders.map(
			(folder) => folder.path,
		);
	} catch {
		return [];
	}
}

/** The gate of the workspace at `workspaceDir` (a directory under `~/.letra/workspaces`). */
export function writeGateForWorkspace(workspaceDir: string): WriteGate {
	return createWriteGate({ roots: [workspaceDir, ...registeredFolders(workspaceDir)] });
}

/**
 * The gate of the workspace `root` resolves to: `root` is a workspace directory or a
 * folder that resolves to one. Throws WorkspaceRequiredError when none resolves.
 */
export function writeGateFor(root: string): WriteGate {
	return writeGateForWorkspace(getLetraDir(root));
}

/**
 * Only `letra init` creates `~/.letra/workspaces/<x>` (ITEM-138): this is the one place
 * the gate receives a new root, explicitly, before the directory exists, together with
 * the folders init is about to register in it.
 */
export function writeGateForNewWorkspace(workspaceDir: string, folders: string[] = []): WriteGate {
	return createWriteGate({ roots: [workspaceDir, ...folders] });
}
