import { publishSigned } from "../test/publish-signed.js";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionLog } from "../session-log.js";
import { createWorkflowDefinition, createWorkflowDraft } from "../workflow-versions/service.js";
import { backlogImportGitHub, backlogImportLinear } from "./flow-import-issues.js";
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

function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
	return vi.fn().mockResolvedValue({
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	}) as unknown as ReturnType<typeof vi.fn>;
}

describe("flow-import-issues", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-flow-import-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		mkdirSync(tmpDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	});

	describe("backlogImportGitHub", () => {
		it("should import open issues from GitHub", async () => {
			vi.stubGlobal(
				"fetch",
				mockFetch(200, [
					{
						title: "Fix login bug",
						html_url: "https://github.com/owner/repo/issues/1",
						number: 1,
						labels: [{ name: "bug" }],
					},
					{
						title: "Add dark mode",
						html_url: "https://github.com/owner/repo/issues/2",
						number: 2,
						labels: [],
					},
				]),
			);

			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			const result = await backlogImportGitHub(tmpDir, "owner/repo");

			expect(result.imported).toBe(2);
			expect(result.total).toBe(2);

			const loaded = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			expect(loaded.items).toHaveLength(2);
			expect(loaded.items[0].description).toContain("[1] Fix login bug");
			expect(loaded.items[0].description).toContain("(bug)");
			expect(loaded.items[0].source).toBe("github");
			expect(loaded.items[0].sourceUrl).toBe("https://github.com/owner/repo/issues/1");
			expect(loaded.items[1].description).toBe("[2] Add dark mode");
		});

		it("should filter pull requests from results", async () => {
			vi.stubGlobal(
				"fetch",
				mockFetch(200, [
					{
						title: "Fix login bug",
						html_url: "https://github.com/owner/repo/pull/1",
						number: 1,
						pull_request: {},
					},
					{
						title: "Actual issue",
						html_url: "https://github.com/owner/repo/issues/2",
						number: 2,
					},
				]),
			);

			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			const result = await backlogImportGitHub(tmpDir, "owner/repo");

			expect(result.imported).toBe(1);
			expect(result.total).toBe(1);
		});

		it("should exit if no workflow exists", async () => {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("process.exit");
			});

			await expect(backlogImportGitHub(tmpDir, "owner/repo")).rejects.toThrow("process.exit");
			expect(exitSpy).toHaveBeenCalledWith(1);
		});

		it("should exit on API error", async () => {
			vi.stubGlobal("fetch", mockFetch(404, { message: "Not found" }));
			const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("process.exit");
			});

			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			await expect(backlogImportGitHub(tmpDir, "owner/private-repo")).rejects.toThrow(
				"process.exit",
			);
			expect(exitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe("backlogImportLinear", () => {
		it("should import issues from Linear team", async () => {
			vi.stubGlobal(
				"fetch",
				mockFetch(200, {
					data: {
						team: {
							issues: {
								nodes: [
									{
										id: "linear-1",
										title: "Setup CI pipeline",
										url: "https://linear.app/team/issue/CI-1",
										identifier: "CI-1",
									},
									{
										id: "linear-2",
										title: "Add tests",
										url: "https://linear.app/team/issue/CI-2",
										identifier: "CI-2",
									},
								],
							},
						},
					},
				}),
			);

			vi.stubEnv("LINEAR_API_KEY", "lin_api_test");

			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			const result = await backlogImportLinear(tmpDir, "CI");

			expect(result.imported).toBe(2);

			const loaded = JSON.parse(
				readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf-8"),
			);
			expect(loaded.items).toHaveLength(2);
			expect(loaded.items[0].description).toBe("CI-1 Setup CI pipeline");
			expect(loaded.items[0].source).toBe("linear");
			expect(loaded.items[0].sourceUrl).toBe("https://linear.app/team/issue/CI-1");
		});

		it("should exit if LINEAR_API_KEY is missing", async () => {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("process.exit");
			});

			const workflow = createTestWorkflow();
			saveWorkflow(tmpDir, workflow);

			await expect(backlogImportLinear(tmpDir, "CI")).rejects.toThrow("process.exit");
			expect(exitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe("creates through the canonical operation (ITEM-11 AC3)", () => {
		const issues = [
			{ title: "Fix login bug", html_url: "https://github.com/owner/repo/issues/1", number: 1, labels: [] },
			{ title: "Add dark mode", html_url: "https://github.com/owner/repo/issues/2", number: 2, labels: [] },
		];

		/** Publishes a version whose first stage has the given `actors`. */
		function publishFirstStage(actors: "any" | "human-only"): void {
			saveWorkflow(tmpDir, createTestWorkflow());
			mkdirSync(join(fixtureDir(tmpDir), "identity"), { recursive: true });
			writeFileSync(
				join(fixtureDir(tmpDir), "identity", "local.json"),
				JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "test-host", createdAt: new Date().toISOString() }),
			);
			const created = createWorkflowDefinition(tmpDir, {
				name: "Import policy",
				actor: "human:owner",
				content: {
					name: "Import policy",
					initialStageId: "backlog",
					stages: [
						{ id: "backlog", actors, transitions: [{ target: "done" }] },
						{ id: "done", final: true },
					],
				},
			});
			const draft = createWorkflowDraft(tmpDir, created.definition.id, "human:owner");
			publishSigned(tmpDir, created.definition.id, { expectedRevision: draft.revision, actor: "human:owner", reason: "Publish import policy." });
		}

		let previousExitCode: typeof process.exitCode;
		beforeEach(() => {
			previousExitCode = process.exitCode;
			process.exitCode = undefined;
			vi.spyOn(console, "log").mockImplementation(() => {});
			// A deterministic agent caller, whatever runtime runs the suite.
			vi.stubEnv("AI_AGENT", "claude-code");
		});
		afterEach(() => {
			process.exitCode = previousExitCode;
		});

		it("audits each imported item under the real actor and keeps its source", async () => {
			publishFirstStage("any");
			vi.stubGlobal("fetch", mockFetch(200, issues));
			const result = await backlogImportGitHub(tmpDir, "owner/repo");
			expect(result).toEqual({ imported: 2, total: 2 });
			const items = JSON.parse(readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf8")).items;
			expect(items.map((item: { sourceUrl?: string }) => item.sourceUrl)).toEqual(issues.map((issue) => issue.html_url));
			const audits = loadSessionLog(tmpDir).entries.filter((entry) => entry.details?.reasonCode === "ITEM_CREATED");
			expect(audits).toHaveLength(2);
			expect(JSON.stringify(audits)).toContain("agent:claude-code");
			expect(process.exitCode).toBeUndefined();
		});

		it("refuses an agent when the first stage is human-only, creating no item and exiting 1", async () => {
			publishFirstStage("human-only");
			vi.stubGlobal("fetch", mockFetch(200, issues));
			const result = await backlogImportGitHub(tmpDir, "owner/repo");
			expect(result).toEqual({ imported: 0, total: 2 });
			expect(JSON.parse(readFileSync(join(fixtureDir(tmpDir), "workflow.json"), "utf8")).items).toEqual([]);
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining("STAGE_HUMAN_ONLY"));
			expect(process.exitCode).toBe(1);
		});
	});
});
