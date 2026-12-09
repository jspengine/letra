import { findWorkspacesForFolder } from "../workspace/find.js";
import { getWorkspacePath } from "../workspace/index.js";

/**
 * Test helper (130.3): the data directory of the workspace that registered `folder`.
 * Replaces reading the old `.letra-link`, which `letra init` no longer writes.
 */
export function workspaceDirOfFolder(folder: string): string {
	const match = findWorkspacesForFolder(folder).matches[0];
	if (!match) throw new Error(`Nenhum workspace registra ${folder}`);
	return getWorkspacePath(match.workspaceName);
}

