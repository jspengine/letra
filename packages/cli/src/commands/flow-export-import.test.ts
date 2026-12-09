import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flowExport } from "./flow-export-import.js";
import { type Workflow, saveWorkflow } from "./flow-init.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

function createTestWorkflow(): Workflow {
	return {
		version: "1.0",
		name: "test-project",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stages: [
			{ id: "backlog", name: "Backlog", order: 0 },
			{ id: "design", name: "Design", order: 1 },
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
	};
}


describe("flow-export-import", () => {
	let tmpDir: string;
	let consoleSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-flow-export-import-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		mkdirSync(tmpDir, { recursive: true });
		consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("flowExport", () => {
		it("should show warning when no workflow exists", async () => {
			flowExport(tmpDir);
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("No workflow found"));
		});

		it("should print formatted JSON", async () => {
			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);
			flowExport(tmpDir);
			const output = (consoleSpy.mock.calls[0][0] ?? "") as string;
			expect(output).toContain('"name": "test-project"');
			expect(output).toContain("  ");
		});

		it("should print minified JSON with --minified", async () => {
			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);
			flowExport(tmpDir, { minified: true });
			const output = (consoleSpy.mock.calls[0][0] ?? "") as string;
			expect(output).toContain('"name":"test-project"');
			expect(output).not.toContain("  ");
		});
	});
});
