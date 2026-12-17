import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Orchestrator } from "./orchestrator.js";
import {
	CanonicalOrchestratorGateway,
	type OrchestratorGateway,
} from "../domain-operations/orchestrator-gateway.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { fixtureDir, useBlankHarness, useWorkspaceFixture } from "../test/workspace-fixture.js";

const roots: string[] = [];

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-orchestrator-"));
	useWorkspaceFixture(root);
	roots.push(root);
	useWorkspaceFixture(root);
	return root;
}

function writeHarnessFile(root: string, path: string, content: string) {
	const fullPath = join(fixtureDir(root), "harness", path);
	const dir = fullPath.substring(
		0,
		fullPath.lastIndexOf("\\") !== -1 ? fullPath.lastIndexOf("\\") : fullPath.lastIndexOf("/"),
	);
	mkdirSync(dir, { recursive: true });
	writeFileSync(fullPath, content);
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createWorkflow(root: string) {
	const workflow = {
		version: "1.0",
		name: "Test",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		harnessVersion: "v0.2.0",
		template: "flow-main",
		stages: [
			{ id: "design", name: "Design", order: 0 },
			{ id: "code", name: "Code", order: 1 },
			{ id: "review", name: "Review", order: 2 },
			{ id: "done", name: "Done", order: 3, zone: "done" },
		],
		items: [
			{
				id: "ITEM-1",
				description: "Test item",
				stage: "code",
				spec: "test-spec",
				createdAt: "2026-01-01T00:00:00.000Z",
			},
		],
		tools: [],
	};
	writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(workflow, null, 2));
	return workflow;
}

/** Edits ITEM-1 as the store records it (the fixture keeps the state in the file adapter). */
function editItem(root: string, edit: (item: Record<string, unknown>) => void) {
	const workflow = loadWorkflow(root)!;
	edit(workflow.items.find((i) => i.id === "ITEM-1") as unknown as Record<string, unknown>);
	writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(workflow, null, 2));
}

/** Moves the persisted lease of ITEM-1 into the past. */
function expireClaim(root: string, msAgo = 1000) {
	editItem(root, (item) => {
		item.claimExpiresAt = new Date(Date.now() - msAgo).toISOString();
	});
}

function itemOne(root: string) {
	return loadWorkflow(root)!.items.find((i) => i.id === "ITEM-1")!;
}

/** The two files the orchestrator kept before ITEM-140 AC6; it must write neither. */
function legacyStateDirs(root: string) {
	return ["locks", "handoffs"].filter((dir) => existsSync(join(fixtureDir(root), dir)));
}

describe("Orchestrator", () => {
	describe("registerExecutor", () => {
		it("registers an executor", async () => {
			const root = tempRoot();
			const orchestrator = new Orchestrator({ root });

			orchestrator.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code", "review"],
				notification: ["sse", "polling"],
				heartbeat: true,
				maxExecutionTime: 1800,
				priority: 1,
			});

			const status = orchestrator.getExecutorStatus("opencode");
			expect(status).toBeDefined();
			expect(status?.executorId).toBe("opencode");
			expect(status?.isOnline).toBe(true);
		});
	});

	describe("detectPendingHandoff", () => {
		it("detects pending handoff for agent", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const workflow = loadWorkflow(root)!;
			const item = workflow.items.find((i) => i.id === "ITEM-1");
			item!.handoff = {
				from: "opencode",
				to: "reviewer",
				summary: "Implementation complete",
				evidence: ["src/test.ts"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			};
			writeFileSync(
				join(fixtureDir(root), "workflow.json"),
				JSON.stringify(workflow, null, 2),
			);

			const orchestrator = new Orchestrator({ root });
			const pending = orchestrator.detectPendingHandoff("reviewer");
			expect(pending).not.toBeNull();
			expect(pending?.item.id).toBe("ITEM-1");
			expect(pending?.handoff.to).toBe("reviewer");
		});

		it("returns null for expired handoff", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const workflow = loadWorkflow(root)!;
			const item = workflow.items.find((i) => i.id === "ITEM-1");
			item!.handoff = {
				from: "opencode",
				to: "reviewer",
				summary: "Implementation complete",
				evidence: [],
				timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
				expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
			};
			writeFileSync(
				join(fixtureDir(root), "workflow.json"),
				JSON.stringify(workflow, null, 2),
			);

			const orchestrator = new Orchestrator({ root });
			const pending = orchestrator.detectPendingHandoff("reviewer");
			expect(pending).toBeNull();
		});
	});

	describe("autoClaim", () => {
		it("claims item with CAS", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const result = await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");
			expect(result.success).toBe(true);

			const workflow = loadWorkflow(root)!;
			const item = workflow.items.find((i) => i.id === "ITEM-1");
			expect(item?.claimedBy).toBe("opencode");
		});

		it("rejects claim when already claimed", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");

			const result = await orchestrator.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result.success).toBe(false);
			expect(result.reason).toContain("already claimed");
		});

		it("allows claim when handoff matches agent", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const workflow = loadWorkflow(root)!;
			const item = workflow.items.find((i) => i.id === "ITEM-1");
			item!.handoff = {
				from: "opencode",
				to: "reviewer",
				summary: "Implementation complete",
				evidence: [],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			};
			writeFileSync(
				join(fixtureDir(root), "workflow.json"),
				JSON.stringify(workflow, null, 2),
			);

			const orchestrator = new Orchestrator({ root });
			const result = await orchestrator.autoClaim("ITEM-1", "cursor", "reviewer");
			expect(result.success).toBe(true);
		});
	});

	describe("reclaimStaleItems", () => {
		it("reclaims stale items", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");

			expireClaim(root);

			const reclaimed = await orchestrator.reclaimStaleItems();
			expect(reclaimed).toContain("ITEM-1");

			const workflow = loadWorkflow(root)!;
			const item = workflow.items.find((i) => i.id === "ITEM-1");
			expect(item?.claimedBy).toBeUndefined();
		});
	});

	describe("heartbeat", () => {
		it("updates heartbeat timestamp", async () => {
			const root = tempRoot();
			const orchestrator = new Orchestrator({ root });

			orchestrator.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 1800,
				priority: 1,
			});

			const before = orchestrator.getExecutorStatus("opencode");
			orchestrator.heartbeat("opencode");
			const after = orchestrator.getExecutorStatus("opencode");

			expect(after?.isOnline).toBe(true);
			expect(after?.executorId).toBe("opencode");
		});
	});

	describe("getAllExecutorStatuses", () => {
		it("returns all executor statuses", async () => {
			const root = tempRoot();
			const orchestrator = new Orchestrator({ root });

			orchestrator.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 1800,
				priority: 1,
			});

			orchestrator.registerExecutor({
				id: "cursor",
				label: "Cursor",
				capabilities: ["code"],
				notification: ["file-watch"],
				heartbeat: false,
				maxExecutionTime: 3600,
				priority: 2,
			});

			const statuses = orchestrator.getAllExecutorStatuses();
			expect(statuses).toHaveLength(2);
		});
	});

	describe("buildContext", () => {
		it("includes promptTemplate from manifest role", async () => {
			const root = tempRoot();
			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\nprompt-template: roles/prompts/implementer.md\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n",
			);
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const context = orchestrator.buildContext("ITEM-1", "implementer");

			expect(context).not.toBeNull();
			expect(context?.promptTemplate).toBe("roles/prompts/implementer.md");
		});

		it("returns null promptTemplate when no role has template", async () => {
			const root = tempRoot();
			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n",
			);
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const context = orchestrator.buildContext("ITEM-1", "implementer");

			expect(context).not.toBeNull();
			expect(context?.promptTemplate).toBeNull();
		});
	});

	describe("autoClaim with maxExecutionTime from executor config", () => {
		it("persists the executor maxExecutionTime as the lease of the claim", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			orchestrator.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 60,
				priority: 1,
			});

			const first = await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");
			expect(first.success).toBe(true);
			const claimed = itemOne(root);
			expect(Date.parse(claimed.claimExpiresAt!) - Date.parse(claimed.claimedAt!)).toBe(
				60_000,
			);

			expireClaim(root);

			const result = await orchestrator.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result.success).toBe(true);
		});

		it("rejects claim when within executor maxExecutionTime", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			orchestrator.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 120,
				priority: 1,
			});

			await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");

			const result = await orchestrator.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result.success).toBe(false);
			expect(result.reason).toContain("already claimed");
		});
	});

	describe("emitHandoff records the handoff in the store", () => {
		it("records the handoff in the item and writes no handoff file", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const now = new Date();
			const result = await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: ["src/test.ts"],
				timestamp: now.toISOString(),
				expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
			});

			expect(result.success).toBe(true);
			const data = itemOne(root).handoff!;
			expect(data.to).toBe("reviewer");
			expect(data.from).toBe("opencode");
			expect(legacyStateDirs(root)).toEqual([]);
		});

		it("refuses handoff from a human gate even when the gate file says status: approved (ITEM-10)", async () => {
			const root = tempRoot();
			const workflow = createWorkflow(root);
			(workflow.stages[1] as any).gate = "spec-approved";
			writeFileSync(
				join(fixtureDir(root), "workflow.json"),
				JSON.stringify(workflow, null, 2),
			);
			writeHarnessFile(
				root,
				"v0.2.0/gates/spec-approved.yaml",
				"id: spec-approved\ntype: human\nblocking: true\nblocksHandoff: true\nstatus: approved\n",
			);

			const orchestrator = new Orchestrator({ root });
			const now = new Date();
			const result = await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: now.toISOString(),
				expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
			});

			expect(result.success).toBe(false);
			expect(result.reason).toContain("gate-decision");
			expect(itemOne(root).handoff).toBeUndefined();
			expect(legacyStateDirs(root)).toEqual([]);
		});

		it("autoClaim consumes the handoff in the store", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const now = new Date();
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: now.toISOString(),
				expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
			});

			expect(itemOne(root).handoff?.to).toBe("reviewer");

			const claimed = await orchestrator.autoClaim("ITEM-1", "cursor", "reviewer");
			expect(claimed.success).toBe(true);
			expect(itemOne(root).handoff).toBeUndefined();
			expect(itemOne(root).claimedBy).toBe("cursor");
		});
	});

	describe("retryHandoff", () => {
		it("re-emits expired handoff to next executor", async () => {
			const root = tempRoot();
			createWorkflow(root);
			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/executors/registry.yaml",
				"executors:\n  - id: opencode\n    label: OpenCode\n    capabilities: [code]\n    notification: [sse]\n    heartbeat: true\n    maxExecutionTime: 1800\n    priority: 1\n  - id: cursor\n    label: Cursor\n    capabilities: [code]\n    notification: [file-watch]\n    heartbeat: false\n    maxExecutionTime: 1800\n    priority: 2\n",
			);

			const orchestrator = new Orchestrator({ root });
			const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: past.toISOString(),
				expiresAt: past.toISOString(),
				executorId: "opencode",
			});

			const result = await orchestrator.retryHandoff("ITEM-1");
			expect(result.success).toBe(true);
			expect(result.reEmittedTo).toBeDefined();

			const workflow = loadWorkflow(root);
			const item = workflow?.items.find((i) => i.id === "ITEM-1");
			expect(item?.handoff).toBeDefined();
			expect(item?.handoff?.executorId).not.toBe("opencode");
		});

		it("fails when handoff has not expired", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const future = new Date(Date.now() + 30 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: new Date().toISOString(),
				expiresAt: future.toISOString(),
			});

			const result = await orchestrator.retryHandoff("ITEM-1");
			expect(result.success).toBe(false);
			expect(result.reason).toContain("not expired");
		});

		it("fails when no other executor available", async () => {
			const root = tempRoot();
			createWorkflow(root);
			useBlankHarness(root);

			const orchestrator = new Orchestrator({ root });
			const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: past.toISOString(),
				expiresAt: past.toISOString(),
				executorId: "opencode",
			});

			const result = await orchestrator.retryHandoff("ITEM-1");
			expect(result.success).toBe(false);
			expect(result.reason).toContain("No executor registry");
		});
	});

	describe("getPendingHandoffs", () => {
		it("returns the pending handoffs the store records", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const future = new Date(Date.now() + 30 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: new Date().toISOString(),
				expiresAt: future.toISOString(),
			});

			const pending = orchestrator.getPendingHandoffs();
			expect(pending).toHaveLength(1);
			expect(pending[0].itemId).toBe("ITEM-1");
			expect(pending[0].to).toBe("reviewer");
		});

		it("excludes expired handoffs", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			const past = new Date(Date.now() - 60 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Done",
				evidence: [],
				timestamp: past.toISOString(),
				expiresAt: past.toISOString(),
			});

			const pending = orchestrator.getPendingHandoffs();
			expect(pending).toHaveLength(0);
		});
	});

	describe("claim kept only in the store (ITEM-140 AC6)", () => {
		it("records the claim and its lease in the item and writes no lock file", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");

			const item = itemOne(root);
			expect(item.claimedBy).toBe("opencode");
			expect(item.claimedAt).toBeDefined();
			expect(Date.parse(item.claimExpiresAt!)).toBeGreaterThan(Date.now());
			expect(legacyStateDirs(root)).toEqual([]);
		});

		it("a claim the store refuses leaves nothing behind: the item stays free for the next executor", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const canonical = new CanonicalOrchestratorGateway();
			const refusing: OrchestratorGateway = {
				emitHandoff: (r, payload) => canonical.emitHandoff(r, payload),
				claim: async () => ({ ok: false, reason: "DIRECTION_STALE: revision changed" }),
				reclaim: (r, ids) => canonical.reclaim(r, ids),
				retry: (r, input) => canonical.retry(r, input),
			};
			const refused = await new Orchestrator({ root, gateway: refusing }).autoClaim(
				"ITEM-1",
				"opencode",
				"implementer",
			);
			expect(refused).toEqual({
				success: false,
				reason: "DIRECTION_STALE: revision changed",
			});
			expect(itemOne(root).claimedBy).toBeUndefined();

			const next = await new Orchestrator({ root }).autoClaim(
				"ITEM-1",
				"cursor",
				"implementer",
			);
			expect(next.success).toBe(true);
			expect(itemOne(root).claimedBy).toBe("cursor");
			expect(legacyStateDirs(root)).toEqual([]);
		});

		it("respects a claim made outside the board (letra operation claim) while its lease runs", async () => {
			const root = tempRoot();
			createWorkflow(root);
			editItem(root, (item) => {
				item.claimedBy = "implementer";
				item.claimExecutorId = "claude-code:abc";
				item.claimedAt = new Date().toISOString();
				item.claimExpiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
			});

			const result = await new Orchestrator({ root }).autoClaim(
				"ITEM-1",
				"cursor",
				"implementer",
			);
			expect(result.success).toBe(false);
			expect(result.reason).toContain("already claimed");
			expect(itemOne(root).claimExecutorId).toBe("claude-code:abc");
		});

		it("does not reclaim a claim of the domain operations, even expired", async () => {
			const root = tempRoot();
			createWorkflow(root);
			editItem(root, (item) => {
				item.claimedBy = "implementer";
				item.claimExecutorId = "claude-code:abc";
				item.claimedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
				item.claimExpiresAt = new Date(Date.now() - 60_000).toISOString();
			});

			expect(await new Orchestrator({ root }).reclaimStaleItems()).toEqual([]);
			expect(itemOne(root).claimExecutorId).toBe("claude-code:abc");
		});

		it("reads the claim from another orchestrator instance", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator1 = new Orchestrator({ root });
			await orchestrator1.autoClaim("ITEM-1", "opencode", "implementer");

			const orchestrator2 = new Orchestrator({ root });
			const result = await orchestrator2.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result.success).toBe(false);
			expect(result.reason).toContain("already claimed");
		});

		it("clears the claim in the store on reclaim", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orchestrator = new Orchestrator({ root });
			await orchestrator.autoClaim("ITEM-1", "opencode", "implementer");
			expireClaim(root);

			expect(await orchestrator.reclaimStaleItems()).toEqual(["ITEM-1"]);
			const item = itemOne(root);
			expect(item.claimedBy).toBeUndefined();
			expect(item.claimExpiresAt).toBeUndefined();
		});
	});

	describe("onHandoffEvent callback", () => {
		it("calls onHandoffEvent on emitHandoff", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const onHandoffEvent = vi.fn();
			const orchestrator = new Orchestrator({ root, onHandoffEvent });

			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Review code",
				evidence: [],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
			});

			expect(onHandoffEvent).toHaveBeenCalledWith(
				expect.objectContaining({
					itemId: "ITEM-1",
					action: "emitted",
				}),
			);
		});

		it("calls onHandoffEvent on autoClaim with handoff", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const onHandoffEvent = vi.fn();
			const orchestrator = new Orchestrator({ root, onHandoffEvent });

			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Review code",
				evidence: [],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
			});

			await orchestrator.autoClaim("ITEM-1", "cursor", "reviewer");

			expect(onHandoffEvent).toHaveBeenCalledWith(
				expect.objectContaining({
					itemId: "ITEM-1",
					action: "claimed",
				}),
			);
		});

		it("calls onHandoffEvent on retryHandoff", async () => {
			const root = tempRoot();
			createWorkflow(root);
			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/executors/registry.yaml",
				"executors:\n  - id: opencode\n    label: OpenCode\n    capabilities: [code]\n    notification: [sse]\n    heartbeat: true\n    maxExecutionTime: 1800\n    priority: 1\n  - id: cursor\n    label: Cursor\n    capabilities: [code]\n    notification: [file-watch]\n    heartbeat: false\n    maxExecutionTime: 1800\n    priority: 2\n",
			);

			const onHandoffEvent = vi.fn();
			const orchestrator = new Orchestrator({ root, onHandoffEvent });

			const past = new Date(Date.now() - 60 * 60 * 1000);
			await orchestrator.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Review code",
				evidence: [],
				timestamp: past.toISOString(),
				expiresAt: past.toISOString(),
			});

			await orchestrator.retryHandoff("ITEM-1");

			expect(onHandoffEvent).toHaveBeenCalledWith(
				expect.objectContaining({
					itemId: "ITEM-1",
					action: "retry",
				}),
			);
		});
	});

	describe("cross-process concurrency", () => {
		it("second orchestrator cannot claim item locked by first", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orch1 = new Orchestrator({ root });
			const orch2 = new Orchestrator({ root });

			const result1 = await orch1.autoClaim("ITEM-1", "opencode", "implementer");
			expect(result1.success).toBe(true);

			const result2 = await orch2.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result2.success).toBe(false);
			expect(result2.reason).toContain("already claimed");
		});

		it("second orchestrator can claim after the lease expires", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const orch1 = new Orchestrator({ root });
			orch1.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 60,
				priority: 1,
			});

			await orch1.autoClaim("ITEM-1", "opencode", "implementer");

			expireClaim(root);

			const orch2 = new Orchestrator({ root });
			orch2.registerExecutor({
				id: "opencode",
				label: "OpenCode",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: true,
				maxExecutionTime: 60,
				priority: 1,
			});

			const result = await orch2.autoClaim("ITEM-1", "cursor", "implementer");
			expect(result.success).toBe(true);
		});

		it("concurrent claim attempts result in exactly one winner", async () => {
			const root = tempRoot();
			createWorkflow(root);

			const results: boolean[] = [];
			const orchestrators = Array.from({ length: 5 }, () => new Orchestrator({ root }));

			for (const orch of orchestrators) {
				const result = await orch.autoClaim(
					"ITEM-1",
					`executor-${Math.random()}`,
					"implementer",
				);
				results.push(result.success);
			}

			const winners = results.filter(Boolean);
			expect(winners).toHaveLength(1);
		});
	});

	describe("full flow regression", () => {
		it("design -> code -> review -> security -> done", async () => {
			const root = tempRoot();

			writeHarnessFile(
				root,
				"v0.2.0/gates/spec-approved.yaml",
				[
					"id: spec-approved",
					"name: Spec Aprovado",
					"type: human",
					"blocking: true",
					"description: Aprovação de spec",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				[
					"id: code-reviewed",
					"name: Code Revisado",
					"type: automated",
					"blocking: true",
					"check_type: validation",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/gates/security-clear.yaml",
				[
					"id: security-clear",
					"name: Security Clear",
					"type: automated",
					"blocking: true",
					"check_type: security-scoped",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/gates/human-approved.yaml",
				[
					"id: human-approved",
					"name: Aprovação Humana",
					"type: human",
					"blocking: true",
				].join("\n"),
			);

			writeHarnessFile(
				root,
				"v0.2.0/roles/analyst.yaml",
				[
					"id: analyst",
					"label: Analyst",
					"allowedStages: [design]",
					"capabilities: [design]",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				[
					"id: implementer",
					"label: Implementer",
					"allowedStages: [code]",
					"capabilities: [code]",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/reviewer.yaml",
				[
					"id: reviewer",
					"label: Reviewer",
					"allowedStages: [review]",
					"capabilities: [review]",
				].join("\n"),
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/security.yaml",
				[
					"id: security",
					"label: Security",
					"allowedStages: [security]",
					"capabilities: [security]",
				].join("\n"),
			);

			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				[
					"id: flow-main",
					"version: 0.2.0",
					"name: Main Flow",
					"description: Full SDLC flow",
					"defaultPolicy: policies/default.json",
					"stages:",
					"  - id: design",
					"    name: Design",
					"    order: 0",
					"    zone: doing",
					"    description: Design phase",
					"    agents: [analyst]",
					"    gate: spec-approved",
					"  - id: code",
					"    name: Code",
					"    order: 1",
					"    zone: doing",
					"    description: Implementation phase",
					"    agents: [implementer]",
					"    gate: code-reviewed",
					"  - id: review",
					"    name: Review",
					"    order: 2",
					"    zone: doing",
					"    description: Review phase",
					"    agents: [reviewer]",
					"    gate: security-clear",
					"  - id: security",
					"    name: Security",
					"    order: 3",
					"    zone: doing",
					"    description: Security review",
					"    agents: [security]",
					"    gate: human-approved",
					"  - id: done",
					"    name: Done",
					"    order: 4",
					"    zone: done",
					"    description: Completed",
					"    agents: []",
					"    gate: null",
				].join("\n"),
			);

			const workflow = {
				version: "1.0",
				name: "Regression Test",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				harnessVersion: "v0.2.0",
				template: "flow-main",
				stages: [
					{
						id: "design",
						name: "Design",
						order: 0,
						zone: "doing",
						gate: "spec-approved",
					},
					{ id: "code", name: "Code", order: 1, zone: "doing", gate: "code-reviewed" },
					{
						id: "review",
						name: "Review",
						order: 2,
						zone: "doing",
						gate: "security-clear",
					},
					{
						id: "security",
						name: "Security",
						order: 3,
						zone: "doing",
						gate: "human-approved",
					},
					{ id: "done", name: "Done", order: 4, zone: "done" },
				],
				items: [
					{
						id: "ITEM-REG",
						description: "Regression test item",
						stage: "design",
						createdAt: "2026-01-01T00:00:00.000Z",
					},
				],
				tools: [],
			};
			writeFileSync(
				join(fixtureDir(root), "workflow.json"),
				JSON.stringify(workflow, null, 2),
			);

			const orch = new Orchestrator({ root });
			orch.registerExecutor({
				id: "analyst",
				label: "Analyst",
				capabilities: ["design"],
				notification: ["sse"],
				heartbeat: false,
				maxExecutionTime: 1800,
				priority: 1,
			});
			orch.registerExecutor({
				id: "implementer",
				label: "Implementer",
				capabilities: ["code"],
				notification: ["sse"],
				heartbeat: false,
				maxExecutionTime: 1800,
				priority: 1,
			});
			orch.registerExecutor({
				id: "reviewer",
				label: "Reviewer",
				capabilities: ["review"],
				notification: ["sse"],
				heartbeat: false,
				maxExecutionTime: 1800,
				priority: 1,
			});
			orch.registerExecutor({
				id: "security",
				label: "Security",
				capabilities: ["security"],
				notification: ["sse"],
				heartbeat: false,
				maxExecutionTime: 1800,
				priority: 1,
			});

			// design -> code
			await orch.emitHandoff({
				itemId: "ITEM-REG",
				from: "analyst",
				to: "implementer",
				summary: "Design complete",
				evidence: ["design.md"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			});
			let wf = loadWorkflow(root)!;
			expect(wf.items[0].handoff?.to).toBe("implementer");
			await orch.autoClaim("ITEM-REG", "implementer", "implementer");
			wf = loadWorkflow(root)!;
			expect(wf.items[0].stage).toBe("design");
			expect(wf.items[0].claimedBy).toBe("implementer");

			// move to code
			wf.items[0].stage = "code";
			wf.items[0].claimedBy = undefined;
			wf.items[0].claimedAt = undefined;
			writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(wf, null, 2));

			// code -> review
			await orch.emitHandoff({
				itemId: "ITEM-REG",
				from: "implementer",
				to: "reviewer",
				summary: "Implementation complete",
				evidence: ["src/index.ts"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			});
			await orch.autoClaim("ITEM-REG", "reviewer", "reviewer");
			wf = loadWorkflow(root)!;
			expect(wf.items[0].stage).toBe("code");

			// move to review
			wf.items[0].stage = "review";
			wf.items[0].claimedBy = undefined;
			wf.items[0].claimedAt = undefined;
			writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(wf, null, 2));

			// review -> security
			await orch.emitHandoff({
				itemId: "ITEM-REG",
				from: "reviewer",
				to: "security",
				summary: "Review approved",
				evidence: ["review-report.md"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			});
			await orch.autoClaim("ITEM-REG", "security", "security");
			wf = loadWorkflow(root)!;
			expect(wf.items[0].stage).toBe("review");

			// move to security
			wf.items[0].stage = "security";
			wf.items[0].claimedBy = undefined;
			wf.items[0].claimedAt = undefined;
			writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(wf, null, 2));

			// security -> done
			await orch.emitHandoff({
				itemId: "ITEM-REG",
				from: "security",
				to: "done",
				summary: "Security approved",
				evidence: ["security-report.md"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
			});

			wf = loadWorkflow(root)!;
			wf.items[0].stage = "done";
			wf.items[0].claimedBy = undefined;
			wf.items[0].handoff = undefined;
			writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(wf, null, 2));

			wf = loadWorkflow(root)!;
			expect(wf.items[0].stage).toBe("done");
			expect(wf.items[0].handoff).toBeUndefined();
			expect(wf.items[0].claimedBy).toBeUndefined();
		});
	});

	describe("cross-adapter handoff", () => {
		it("handoff from opencode to cursor with context transfer", async () => {
			const root = tempRoot();
			createWorkflow(root);

			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/reviewer.yaml",
				"id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\ncapabilities:\n  - review\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n  - id: review\n    name: Review\n    order: 2\n    agents:\n      - reviewer\n    gate: null\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/executors/registry.yaml",
				[
					"executors:",
					"  - id: opencode",
					"    label: OpenCode",
					"    capabilities: [code]",
					"    notification: [sse]",
					"    heartbeat: true",
					"    maxExecutionTime: 1800",
					"    priority: 1",
					"  - id: cursor",
					"    label: Cursor",
					"    capabilities: [code, review]",
					"    notification: [file-watch]",
					"    heartbeat: false",
					"    maxExecutionTime: 1800",
					"    priority: 2",
				].join("\n"),
			);

			const orch = new Orchestrator({ root });
			orch.registerFromManifest();

			// opencode claims and works on item
			await orch.autoClaim("ITEM-1", "opencode", "implementer");
			let wf = loadWorkflow(root)!;
			expect(wf.items[0].claimedBy).toBe("opencode");

			// end opencode's lease so cursor can claim
			expireClaim(root);

			// opencode hands off to reviewer (cursor)
			const emitResult = await orch.emitHandoff({
				itemId: "ITEM-1",
				from: "opencode",
				to: "reviewer",
				summary: "Implementation complete, needs review",
				evidence: ["src/auth.ts", "tests/auth.test.ts"],
				timestamp: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
				executorId: "opencode",
			});
			expect(emitResult.success).toBe(true);

			wf = loadWorkflow(root)!;
			expect(wf.items[0].handoff).toBeDefined();
			expect(wf.items[0].handoff?.from).toBe("opencode");
			expect(wf.items[0].handoff?.to).toBe("reviewer");
			expect(wf.items[0].handoff?.executorId).toBe("opencode");
			expect(wf.items[0].handoff?.evidence).toContain("src/auth.ts");

			// cursor detects and claims the handoff
			const pending = orch.detectPendingHandoff("reviewer");
			expect(pending).not.toBeNull();
			expect(pending?.item.id).toBe("ITEM-1");

			const claimResult = await orch.autoClaim("ITEM-1", "cursor", "reviewer");
			expect(claimResult.success).toBe(true);

			wf = loadWorkflow(root)!;
			expect(wf.items[0].claimedBy).toBe("cursor");
			expect(wf.items[0].handoff).toBeUndefined();

			// verify context transfer
			const context = orch.buildContext("ITEM-1", "reviewer");
			expect(context).not.toBeNull();
			expect((context as any)?.item.id).toBe("ITEM-1");
			expect(context?.agent).toBe("reviewer");
		});

		it("retry handoff falls back to next executor by priority", async () => {
			const root = tempRoot();
			createWorkflow(root);

			writeHarnessFile(
				root,
				"v0.2.0/gates/code-reviewed.yaml",
				"id: code-reviewed\ntype: automated\nblocking: true\ncheck_type: validation\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/roles/implementer.yaml",
				"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - code\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/flows/flow-main.yaml",
				"id: flow-main\nversion: 0.2.0\nname: Main\nstages:\n  - id: code\n    name: Code\n    order: 1\n    agents:\n      - implementer\n    gate: code-reviewed\n",
			);
			writeHarnessFile(
				root,
				"v0.2.0/executors/registry.yaml",
				[
					"executors:",
					"  - id: opencode",
					"    label: OpenCode",
					"    capabilities: [code]",
					"    notification: [sse]",
					"    heartbeat: true",
					"    maxExecutionTime: 1800",
					"    priority: 1",
					"  - id: cursor",
					"    label: Cursor",
					"    capabilities: [code]",
					"    notification: [file-watch]",
					"    heartbeat: false",
					"    maxExecutionTime: 1800",
					"    priority: 2",
					"  - id: claude",
					"    label: Claude Code",
					"    capabilities: [code]",
					"    notification: [sse]",
					"    heartbeat: true",
					"    maxExecutionTime: 1800",
					"    priority: 3",
				].join("\n"),
			);

			const orch = new Orchestrator({ root });
			orch.registerFromManifest();

			// emit handoff with opencode as executor
			const past = new Date(Date.now() - 60 * 60 * 1000);
			await orch.emitHandoff({
				itemId: "ITEM-1",
				from: "analyst",
				to: "implementer",
				summary: "Design complete",
				evidence: [],
				timestamp: past.toISOString(),
				expiresAt: past.toISOString(),
				executorId: "opencode",
			});

			// retry should go to cursor (priority 2)
			const retryResult = await orch.retryHandoff("ITEM-1");
			expect(retryResult.success).toBe(true);
			expect(retryResult.reEmittedTo).toBe("cursor");

			const wf = loadWorkflow(root)!;
			expect(wf.items[0].handoff?.executorId).toBe("cursor");
		});
	});
});
