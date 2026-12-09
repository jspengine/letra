import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flowDiff } from "./flow-edit-diff.js";
import { type Workflow, saveWorkflow } from "./flow-init.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

function createTestWorkflow(overrides?: Partial<Workflow>): Workflow {
	return {
		version: "1.0",
		name: "test-project",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stages: [
			{ id: "backlog", name: "Backlog", order: 0 },
			{ id: "design", name: "Design", order: 1 },
			{ id: "code", name: "Code", order: 2 },
			{ id: "review", name: "Review", order: 3 },
			{ id: "done", name: "Done", order: 4 },
		],
		items: [
			{
				id: "ITEM-1",
				description: "First task",
				stage: "backlog",
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		],
		tools: ["cursor"],
		...overrides,
	};
}

// `flow edit` used to write these snapshots; it was removed (ITEM-11), and
// `flow diff` keeps reading the ones that exist, so the tests write them.
function writeSnapshot(root: string, workflow: Workflow, version: string): void {
	useWorkspaceFixture(root);
	writeFileSync(join(fixtureDir(root), `workflow.v${version}.json`), JSON.stringify(workflow, null, 2));
}

describe("flow-edit-diff", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-flow-edit-diff-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		mkdirSync(tmpDir, { recursive: true });
		vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("flowDiff", () => {
		it("should show diff between current and last backup", async () => {
			writeSnapshot(tmpDir, createTestWorkflow(), "1.0.0");
			saveWorkflow(tmpDir, createTestWorkflow({ version: "1.1.0", name: "Novo Nome" }));
			flowDiff(tmpDir);
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Novo Nome"));
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("test-project"));
		});

		it("should show diff between specific versions", async () => {
			writeSnapshot(tmpDir, createTestWorkflow(), "1.0.0");
			writeSnapshot(tmpDir, createTestWorkflow({ version: "1.1.0", name: "Edit 1" }), "1.1.0");
			saveWorkflow(tmpDir, createTestWorkflow({ version: "1.2.0", name: "Edit 2" }));
			flowDiff(tmpDir, "1.0.0", "1.1.0");
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Edit 1"));
		});

		it("should show message when no workflow found", async () => {
			flowDiff(tmpDir);
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("No workflow found"));
		});

		it("should show message when no backup found", async () => {
			saveWorkflow(tmpDir, createTestWorkflow());
			flowDiff(tmpDir);
			expect(console.log).toHaveBeenCalledWith(
				expect.stringContaining("No backup versions found"),
			);
		});
	});
});
