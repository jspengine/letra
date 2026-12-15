import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backlogAdd, backlogList } from "./flow-backlog.js";
import { type Workflow, saveWorkflow } from "./flow-init.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

function createTestWorkflow(): Workflow {
	return {
		version: "1.0",
		name: "test",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stages: [
			{ id: "backlog", name: "Backlog", order: 0 },
			{ id: "doing", name: "Doing", order: 1 },
			{ id: "done", name: "Done", order: 2 },
		],
		items: [],
		tools: ["cursor"],
	};
}

describe("flow-backlog", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-flow-backlog-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		mkdirSync(tmpDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("backlogAdd", () => {
		it("should add item to first stage", async () => {
			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			await backlogAdd(tmpDir, "My first task");

			const loaded = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			expect(loaded.items).toHaveLength(1);
			expect(loaded.items[0].description).toBe("My first task");
			expect(loaded.items[0].stage).toBe("backlog");
			expect(loaded.items[0].id).toBe("ITEM-1");
		});

		it("should auto-increment item IDs", async () => {
			const workflow = createTestWorkflow();
			workflow.items.push({
				id: "ITEM-1",
				description: "Existing",
				stage: "backlog",
				createdAt: "2026-01-01T00:00:00.000Z",
			});
			saveWorkflow(tmpDir, workflow);

			await backlogAdd(tmpDir, "Second task");

			const loaded = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			expect(loaded.items).toHaveLength(2);
			expect(loaded.items[1].id).toBe("ITEM-2");
		});

		it("should update workflow updatedAt", async () => {
			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			const before = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			await backlogAdd(tmpDir, "Task");

			const after = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			expect(after.updatedAt).not.toBe(before.updatedAt);
		});
	});

	describe("backlogList", () => {
		function descriptionLines(description: string, width: number): string[] {
			const workflow = createTestWorkflow();
			workflow.items.push({
				id: "ITEM-1",
				description,
				stage: "backlog",
				createdAt: "2026-01-01T00:00:00.000Z",
			});
			saveWorkflow(tmpDir, workflow);
			const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
			Object.defineProperty(process.stdout, "columns", {
				configurable: true,
				value: width + 2,
			});
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				backlogList(tmpDir);
				return log.mock.calls.slice(2, -1).map(([line]) => String(line).slice(2));
			} finally {
				if (columns) Object.defineProperty(process.stdout, "columns", columns);
				else Reflect.deleteProperty(process.stdout, "columns");
			}
		}

		it("keeps words that fit intact and preserves every space", () => {
			const description = "alpha  beta gamma delta";
			const lines = descriptionLines(description, 12);
			expect(lines).toEqual(["alpha  beta ", "gamma delta"]);
			expect(lines.join("")).toBe(description);
			expect(lines.flatMap((line) => line.trim().split(/\s+/))).toEqual(
				description.split(/\s+/),
			);
		});

		it("splits only words longer than the width without losing text", () => {
			const description = "alpha abcdefghijklmnopq beta";
			const lines = descriptionLines(description, 8);
			expect(lines).toEqual(["alpha ", "abcdefgh", "ijklmnop", "q beta"]);
			expect(lines.every((line) => Array.from(line).length <= 8)).toBe(true);
			expect(lines.join("")).toBe(description);
		});

		it("keeps a word exactly as wide as the available line intact", () => {
			expect(descriptionLines("one abcdefgh two", 8)).toEqual(["one ", "abcdefgh", " two"]);
		});

		it("shows the claim indicator only on the claimed item line", () => {
			const workflow = listFixture();
			workflow.items[0].claimedBy = "implementer";
			saveWorkflow(tmpDir, workflow);
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			backlogList(tmpDir);
			const lines = log.mock.calls.map(([line]) => String(line));
			expect(lines.find((line) => line.includes("ITEM-1"))).toContain("\u{1f916}");
			expect(lines.find((line) => line.includes("ITEM-2"))).not.toContain("\u{1f916}");
		});

		function listFixture() {
			const workflow = createTestWorkflow();
			workflow.stages[2].zone = "done";
			workflow.items = [
				{
					id: "ITEM-1",
					description:
						"Descrição completa muito longa que precisa aparecer inteira sem reticências no terminal.",
					stage: "backlog",
					spec: "sample",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "ITEM-2",
					description: "Finalizado",
					stage: "done",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "ITEM-3",
					description: "[ARCHIVED] antigo",
					stage: "backlog",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "ITEM-4",
					description: "Em execução",
					stage: "doing",
					createdAt: "2026-01-01T00:00:00.000Z",
				},
			];
			saveWorkflow(tmpDir, workflow);
			return workflow;
		}
		it("wraps the complete description at the terminal width without changing storage", () => {
			const workflow = listFixture();
			const before = readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf8");
			const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
			Object.defineProperty(process.stdout, "columns", { configurable: true, value: 40 });
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			backlogList(tmpDir);
			if (columns) Object.defineProperty(process.stdout, "columns", columns);
			else Reflect.deleteProperty(process.stdout, "columns");
			const lines = log.mock.calls.map(([line]) => String(line));
			const descriptionLines = lines.slice(2, 5);
			expect(descriptionLines.map((line) => line.slice(2)).join("")).toBe(
				workflow.items[0].description,
			);
			expect(descriptionLines.every((line) => line.length <= 40)).toBe(true);
			expect(lines.join("\n")).not.toContain("…");
			expect(readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf8")).toBe(before);
		});
		it("prints wide descriptions on one line", () => {
			const workflow = listFixture();
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			backlogList(tmpDir, { wide: true });
			expect(
				log.mock.calls.some(([line]) => line === `  ${workflow.items[0].description}`),
			).toBe(true);
		});
		it("emits only JSON with full fields and numeric age", () => {
			const workflow = listFixture();
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			backlogList(tmpDir, { json: true });
			expect(log).toHaveBeenCalledTimes(1);
			const rows = JSON.parse(String(log.mock.calls[0][0]));
			expect(rows[0]).toEqual({
				id: "ITEM-1",
				description: workflow.items[0].description,
				stage: "backlog",
				spec: "sample",
				age: expect.any(Number),
			});
			expect(rows[1].spec).toBeNull();
		});
		it("combines stage and open filters and returns an empty JSON array for no matches", () => {
			listFixture();
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			backlogList(tmpDir, { json: true, open: true });
			expect(
				JSON.parse(String(log.mock.calls.at(-1)?.[0])).map(
					(item: { id: string }) => item.id,
				),
			).toEqual(["ITEM-1", "ITEM-4"]);
			backlogList(tmpDir, { json: true, open: true, stage: "backlog" });
			expect(
				JSON.parse(String(log.mock.calls.at(-1)?.[0])).map(
					(item: { id: string }) => item.id,
				),
			).toEqual(["ITEM-1"]);
			backlogList(tmpDir, { json: true, stage: "missing" });
			expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
		});

		it("should print empty message when no items", () => {
			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			const result = backlogList(tmpDir);
			expect(result).toBeUndefined();
		});

		it("should list items when they exist", () => {
			const workflow = createTestWorkflow();
			workflow.items.push({
				id: "ITEM-1",
				description: "Task A",
				stage: "backlog",
				createdAt: new Date().toISOString(),
			});
			saveWorkflow(tmpDir, workflow);

			const result = backlogList(tmpDir);
			expect(result).toBeUndefined();
		});
	});
});
