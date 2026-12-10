import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { canonicalPath } from "../workspace/folders.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { getWorkspacePath, getWorkspacesDir } from "../workspace/index.js";

/**
 * Test helper (ITEM-138): a folder `root` that belongs to a workspace.
 *
 * Since 130.3 no marker in the folder resolves a workspace, so a test that used to
 * lay out `<root>/.letra/...` now gets `~/.letra/workspaces/<x>` in the isolated home,
 * with `root` registered in its `folders`. Whatever `<root>/.letra` already held is
 * moved there. Calling it again for the same root returns the same workspace.
 */
export interface WorkspaceFixture {
	/** The workspace directory (what `<root>/.letra` used to be). */
	dir: string;
	/** Directory name under `~/.letra/workspaces`. */
	name: string;
	id: string;
}

function fixtureName(root: string): string {
	const digest = createHash("sha1")
		.update(canonicalPath(root).toLowerCase())
		.digest("hex")
		.slice(0, 8);
	return `fx-${digest}`;
}

export function useWorkspaceFixture(root: string): WorkspaceFixture {
	const folder = canonicalPath(resolve(root));
	const name = fixtureName(folder);
	const dir = getWorkspacePath(name);
	const file = join(dir, "workspace.json");

	if (!existsSync(file)) {
		mkdirSync(folder, { recursive: true });
		mkdirSync(getWorkspacesDir(), { recursive: true });
		mkdirSync(dir, { recursive: true });
		const id = `ws_${name.slice(3)}`;
		writeFileSync(
			file,
			`${JSON.stringify({ id, name, folders: [{ name: basename(folder) || "root", path: folder }] }, null, 2)}\n`,
			"utf-8",
		);
		const legacy = join(folder, ".letra");
		if (existsSync(legacy)) {
			cpSync(legacy, dir, { recursive: true, force: true });
			rmSync(legacy, { recursive: true, force: true });
		}
		clearWorkspaceCache();
	}

	const parsed = JSON.parse(readFileSync(file, "utf-8")) as { id: string };
	return { dir, name, id: parsed.id };
}

/** `useWorkspaceFixture(root).dir`: the data directory of the workspace that holds `root`. */
export function fixtureDir(root: string): string {
	return useWorkspaceFixture(root).dir;
}

/**
 * A workspace of its own with an empty harness: no roles, gates or flows. Since 130.3 a
 * workspace without a harness reads the default one the package ships; a test that builds
 * its own workflow and means "no harness rules" says so with this.
 */
export function useBlankHarness(root: string, version = "v0.2.0"): void {
	mkdirSync(join(fixtureDir(root), "harness", version), { recursive: true });
}
