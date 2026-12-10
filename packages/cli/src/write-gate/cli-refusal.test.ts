import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Workflow, saveWorkflow } from "../commands/flow-init.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

const scratch: string[] = [];

function tempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	scratch.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const workflow: Workflow = {
	version: "1.0",
	name: "gate",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	stages: [{ id: "backlog", name: "Backlog", order: 0 }],
	items: [],
	tools: [],
};

describe("the CLI refuses a write outside the workspace (ITEM-139 AC5)", () => {
	it("exits with code 1, names the paths and the roots, and writes nothing", () => {
		const folder = tempDir("letra-gate-cli-folder-");
		const outside = tempDir("letra-gate-cli-out-");
		const workspace = useWorkspaceFixture(folder);
		saveWorkflow(folder, workflow);
		const requested = join(outside, "diagram.md");

		const entry = resolve(__dirname, "..", "index.ts");
		const run = spawnSync(
			"npx",
			["tsx", entry, "flow", "visualize", "--output", `"${requested}"`],
			{
				cwd: folder,
				encoding: "utf-8",
				shell: true,
				env: { ...process.env },
			},
		);

		expect(run.status).toBe(1);
		expect(run.stderr).toContain("WRITE_OUTSIDE_WORKSPACE");
		expect(run.stderr).toContain(requested);
		expect(run.stderr).toContain(realpathSync.native(workspace.dir));
		expect(run.stderr).toContain(folder);
		expect(run.stderr).not.toMatch(/\n\s+at /);
		expect(readdirSync(outside)).toEqual([]);
	}, 60000);
});
