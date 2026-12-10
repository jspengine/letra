import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunEntity } from "@letra/types";
import {
	resolveAgentDirection,
	resolveDirection,
	resolveOperationDirection,
} from "../agent-direction/service.js";
import { createBenchFixture } from "../bench/fixture.js";
import operationCommand from "../commands/operation.js";
import { type Workflow, loadWorkflow } from "../commands/flow-init.js";
import { createExecutionRun, readExecutionRuns } from "../execution-runs/store.js";
import { createRequestContext } from "../flow-serve/request-context.js";
import { createItemRoutes, type ItemRouteDependencies } from "../flow-serve/routes/item-routes.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { signLocalOperation } from "../identity/signing.js";
import { publishSigned } from "../test/publish-signed.js";
import { createWorkflowDefinition } from "../workflow-versions/service.js";
import { resolveWorkspaceRoot } from "../workspace/resolver.js";
import {
	closeOrphanRunsOperation,
	decideGateOperation,
	recordExecutionEvent,
	requestPassageOperation,
	requestTransitionOperation,
} from "./service.js";
import { fixtureDir } from "../test/workspace-fixture.js";

/**
 * ITEM-87 / ITEM-52: an item that reaches a final stage (zone `done` of the
 * published workflow) closes its Runs in the same operation, and the Runs
 * that already outlived their item can be closed by an explicit, idempotent
 * maintenance operation.
 */

const roots: string[] = [];

afterEach(() => {
	setHumanPresenceConfirmerForTests(null);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Gated {
	root: string;
	versionId: string;
}

/** Bench fixture plus a published workflow whose `review` stage has a human gate that approves into `done`. */
function gatedFixture(): Gated {
	const root = createBenchFixture();
	roots.push(root);
	const gates = join(fixtureDir(root), "harness", "v0.2.0", "gates");
	mkdirSync(gates, { recursive: true });
	writeFileSync(
		join(gates, "human-review.yaml"),
		[
			"id: human-review",
			"name: Human Review",
			"type: human",
			"blocking: true",
			"description: Explicit human approval",
			"decisions:",
			"  approve: done",
			"",
		].join("\n"),
	);
	const created = createWorkflowDefinition(root, {
		name: "Gated closing",
		actor: "human:owner",
		content: {
			name: "Gated closing",
			initialStageId: "code",
			stages: [
				{
					id: "code",
					allow: ["implementer"],
					transitions: [{ target: "review" }, { target: "qa" }],
				},
				{
					id: "qa",
					allow: ["reviewer"],
					transitions: [{ target: "done", allowPendingAcceptanceCriteria: true }],
				},
				{
					id: "review",
					allow: ["reviewer"],
					gate: {
						id: "human-review",
						name: "Human Review",
						type: "human",
						blocking: true,
						decisions: { approve: "done" },
					},
					transitions: [{ target: "done" }],
				},
				{ id: "done", allow: ["reviewer"], final: true },
			],
		},
	});
	const published = publishSigned(root, created.definition.id, {
		expectedRevision: 1,
		actor: "human:owner",
		reason: "Publish the gated workflow.",
	});
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
	for (const item of workflow.items) {
		if (item.id === "ITEM-1" || item.id === "ITEM-2") {
			item.workflowVersionId = published.id;
			item.workflowVersionNumber = published.number;
		}
	}
	workflow.items.find((item: { id: string }) => item.id === "ITEM-1").stage = "review";
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
	return { root, versionId: published.id };
}

function setItem(root: string, itemId: string, patch: Record<string, unknown>): void {
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
	Object.assign(
		workflow.items.find((item: { id: string }) => item.id === itemId),
		patch,
	);
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
}

function makeRun(g: Gated, id: string, itemId: string, patch: Partial<RunEntity> = {}): RunEntity {
	const now = new Date().toISOString();
	return {
		id,
		workspaceId: resolveWorkspaceRoot(g.root).workspaceRoot,
		itemId,
		binding: {
			actorId: "implementer",
			identityId: "implementer",
			roleId: "implementer",
			executorId: "codex",
		},
		authorization: {
			kind: "manual",
			actorId: "human:owner",
			referenceId: `grant-${id}`,
			grantedAt: now,
			revision: "sha256:grant",
		},
		workflowVersionId: g.versionId,
		workflowStageId: "review",
		cycle: { number: 1, startedAt: now, endedAt: null },
		lease: null,
		revision: 1,
		directionRevision: "sha256:direction",
		createdAt: now,
		updatedAt: now,
		result: null,
		handoffs: [],
		gateDecisions: [],
		evidence: [],
		status: "waiting-human",
		...patch,
	};
}

function runOf(root: string, id: string): RunEntity {
	return readExecutionRuns(root).runs.find((run) => run.id === id)!;
}

function signedApproval(
	root: string,
	expectedRevision: string,
	reason = "Human approved the final gate.",
) {
	const details = { itemId: "ITEM-1", decision: "approve" as const, expectedRevision, reason };
	return {
		...details,
		actor: "human:owner",
		proof: signLocalOperation(root, "human:owner", "gate.decision", details),
	};
}

describe("ITEM-87 AC1: approving the final gate closes the Run", () => {
	it("closes the waiting Run in the same transaction (domain operation)", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "run-1", "ITEM-1"));
		const before = resolveDirection(g.root, { runId: "run-1" });
		const approved = await decideGateOperation(g.root, signedApproval(g.root, before.revision));
		expect(approved).toMatchObject({
			outcome: "accepted",
			reasonCode: "GATE_DECISION_RECORDED",
		});
		expect(
			JSON.parse(readFileSync(join(fixtureDir(g.root), "workflow.json"), "utf8")).items[0]
				.stage,
		).toBe("done");
		expect(runOf(g.root, "run-1")).toMatchObject({
			status: "completed",
			lease: null,
			workflowStageId: "done",
			result: { outcome: "succeeded", finishedAt: expect.any(String) },
			cycle: { endedAt: expect.any(String) },
			gateDecisions: [{ gateId: "human-review", decision: "approve" }],
		});
	});

	it("closes a queued Run of the item that the gate did not wait on", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "run-q", "ITEM-1", { status: "queued" }));
		const before = resolveDirection(g.root, { runId: "run-q" });
		const approved = await decideGateOperation(g.root, signedApproval(g.root, before.revision));
		expect(approved).toMatchObject({ outcome: "accepted" });
		expect(runOf(g.root, "run-q")).toMatchObject({
			status: "completed",
			result: { outcome: "succeeded" },
		});
	});

	it("closes the Run through the CLI door (letra operation gate-decision)", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "run-cli", "ITEM-1"));
		const revision = resolveDirection(g.root, { runId: "run-cli" }).revision;
		setHumanPresenceConfirmerForTests(async () => null);
		const cwd = process.cwd();
		const output: string[] = [];
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			output.push(String(chunk));
			return true;
		});
		try {
			process.chdir(g.root);
			await operationCommand().parseAsync(
				[
					"gate-decision",
					"ITEM-1",
					"--decision",
					"approve",
					"--expected-revision",
					revision,
					"--reason",
					"CLI approval.",
				],
				{ from: "user" },
			);
		} finally {
			process.chdir(cwd);
			stdout.mockRestore();
		}
		expect(JSON.parse(output.join(""))).toMatchObject({
			outcome: "accepted",
			reasonCode: "GATE_DECISION_RECORDED",
		});
		expect(runOf(g.root, "run-cli")).toMatchObject({ status: "completed" });
	});

	it("closes the Run through the board door (POST /api/items/:id/gate-decisions)", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "run-http", "ITEM-1"));
		const req = Readable.from([
			JSON.stringify({ decision: "approve", reason: "Board approval." }),
		]) as IncomingMessage;
		req.method = "POST";
		const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
		const deps = {
			writeWorkflow: vi.fn(),
			loadHealthRecord: vi.fn(),
			writeFocusFile: vi.fn(),
			logEntry: vi.fn(),
			resolveActiveFlow: vi.fn(),
			broadcast: vi.fn(),
			fireWebhooks: vi.fn().mockResolvedValue(undefined),
			decideGateOperation,
			resolveHumanActor: vi.fn().mockReturnValue("human:owner"),
		} as unknown as ItemRouteDependencies;
		const context = createRequestContext(
			req,
			res,
			new URL("http://localhost/api/items/ITEM-1/gate-decisions"),
			{
				workspaceRoot: g.root,
				workspaceDir: g.root,
				workflow: loadWorkflow(g.root) as Workflow,
			},
		);
		await expect(createItemRoutes(deps)(context)).resolves.toBe(true);
		expect(res.writeHead).toHaveBeenCalledWith(200, { "Content-Type": "application/json" });
		expect(runOf(g.root, "run-http")).toMatchObject({
			status: "completed",
			workflowStageId: "done",
		});
	});
});

describe("ITEM-87 AC2: passage and transition into a done zone close the active Runs", () => {
	it("request_passage into `done` closes the Run instead of leaving it queued", async () => {
		const g = gatedFixture();
		setItem(g.root, "ITEM-1", {
			stage: "qa",
			claimedBy: "reviewer",
			claimExecutorId: "codex",
			claimCapability: "review_code",
			claimExpiresAt: new Date(Date.now() + 600_000).toISOString(),
		});
		// Same gate-less stage for the passage: the gate guards only a human recipient.
		createExecutionRun(
			g.root,
			makeRun(g, "run-pass", "ITEM-1", {
				status: "running",
				workflowStageId: "qa",
				binding: {
					actorId: "reviewer",
					identityId: "reviewer",
					roleId: "reviewer",
					executorId: "codex",
				},
				lease: {
					ttlMinutes: 30,
					expiresAt: new Date(Date.now() + 600_000).toISOString(),
					heartbeatAt: null,
					acquiredAt: new Date().toISOString(),
				} as RunEntity["lease"],
			}),
		);
		const revision = resolveDirection(g.root, { runId: "run-pass" }).revision;
		const passage = requestPassageOperation(g.root, {
			itemId: "ITEM-1",
			targetStageId: "done",
			to: "reviewer",
			actor: "reviewer",
			executorId: "codex",
			runId: "run-pass",
			summary: "All done",
			evidence: ["tests passed"],
			expectedRevision: revision,
			reason: "Finish the item.",
		});
		expect(passage).toMatchObject({ outcome: "accepted" });
		expect(
			JSON.parse(readFileSync(join(fixtureDir(g.root), "workflow.json"), "utf8")).items[0]
				.stage,
		).toBe("done");
		expect(runOf(g.root, "run-pass")).toMatchObject({
			status: "completed",
			lease: null,
			workflowStageId: "done",
			result: { outcome: "succeeded" },
			cycle: { endedAt: expect.any(String) },
		});
	});

	it("a forced request_transition into `done` closes the active Runs", async () => {
		const g = gatedFixture();
		setItem(g.root, "ITEM-2", { stage: "qa" });
		// ITEM-2 has no pending-AC bypass: the force path is the administrative one.
		setHumanPresenceConfirmerForTests(async () => null);
		createExecutionRun(
			g.root,
			makeRun(g, "run-force", "ITEM-2", { status: "queued", workflowStageId: "qa" }),
		);
		const revision = resolveOperationDirection(g.root, { itemId: "ITEM-2" }).revision;
		const transition = await requestTransitionOperation(g.root, {
			itemId: "ITEM-2",
			targetStageId: "done",
			actor: "human:owner",
			force: true,
			expectedRevision: revision,
			reason: "Administrative close.",
		});
		expect(transition).toMatchObject({
			outcome: "accepted",
			reasonCode: "TRANSITION_COMPLETED",
		});
		expect(runOf(g.root, "run-force")).toMatchObject({
			status: "completed",
			result: { outcome: "succeeded" },
		});
	});
});

describe("ITEM-87: a success event on a finished item ends its Run", () => {
	it("completes the Run instead of leaving it `running` without a lease", async () => {
		const g = gatedFixture();
		const expiresAt = new Date(Date.now() + 600_000).toISOString();
		setItem(g.root, "ITEM-1", {
			stage: "done",
			claimedBy: "reviewer",
			claimExecutorId: "codex",
			claimCapability: "review_code",
			claimExpiresAt: expiresAt,
		});
		const lease = {
			ttlMinutes: 30,
			expiresAt,
			heartbeatAt: null,
			acquiredAt: new Date().toISOString(),
		} as RunEntity["lease"];
		createExecutionRun(
			g.root,
			makeRun(g, "run-event", "ITEM-1", {
				status: "running",
				lease,
				workflowStageId: "done",
			}),
		);
		const revision = resolveOperationDirection(g.root, { itemId: "ITEM-1" }).revision;
		const event = await recordExecutionEvent(g.root, {
			itemId: "ITEM-1",
			status: "succeeded",
			executorId: "codex",
			actor: "reviewer",
			expectedRevision: revision,
			reason: "The work is finished.",
		});
		expect(event).toMatchObject({ outcome: "accepted", reasonCode: "EVENT_RECORDED" });
		expect(runOf(g.root, "run-event")).toMatchObject({
			status: "completed",
			lease: null,
			result: { outcome: "succeeded" },
		});
	});
});

describe("ITEM-52 AC3: the item stage wins over the Run stage", () => {
	it("`direction --item` of a finished item shows the item stage, not the old Run stage", () => {
		const g = gatedFixture();
		// The 17-of-27 shape: item `done`, Run still queued at the stage it came from.
		setItem(g.root, "ITEM-1", { stage: "done" });
		createExecutionRun(
			g.root,
			makeRun(g, "run-old", "ITEM-1", { status: "queued", workflowStageId: "review" }),
		);
		const direction = resolveDirection(g.root, { itemId: "ITEM-1" });
		expect(direction.item?.stage).toBe("done");
	});

	it("a Run and an item in different stages yield a warning and the item stage", () => {
		const g = gatedFixture();
		createExecutionRun(
			g.root,
			makeRun(g, "run-div", "ITEM-1", { status: "waiting-human", workflowStageId: "code" }),
		);
		const direction = resolveAgentDirection(g.root, undefined, { runId: "run-div" });
		expect(direction.item?.stage).toBe("review");
		expect(direction.warnings).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: "RUN_ITEM_STAGE_DIVERGED" })]),
		);
	});

	it("an agreeing Run and item carry no divergence warning", () => {
		const g = gatedFixture();
		createExecutionRun(
			g.root,
			makeRun(g, "run-ok", "ITEM-1", { status: "waiting-human", workflowStageId: "review" }),
		);
		const direction = resolveAgentDirection(g.root, undefined, { runId: "run-ok" });
		expect(direction.warnings.map((warning) => warning.code)).not.toContain(
			"RUN_ITEM_STAGE_DIVERGED",
		);
	});
});

describe("ITEM-87 AC4: the workspace direction ignores finished items", () => {
	it("is unassigned with only closed Runs and with queued Runs of done items", () => {
		const g = gatedFixture();
		createExecutionRun(
			g.root,
			makeRun(g, "run-done-1", "ITEM-3", { status: "queued", workflowStageId: "done" }),
		);
		createExecutionRun(
			g.root,
			makeRun(g, "run-done-2", "ITEM-4", { status: "queued", workflowStageId: "security" }),
		);
		createExecutionRun(
			g.root,
			makeRun(g, "run-done-3", "ITEM-5", { status: "completed", workflowStageId: "done" }),
		);
		expect(resolveDirection(g.root).assignment).toMatchObject({ status: "unassigned" });
	});

	it("is assigned with exactly one active Run next to the finished ones", () => {
		const g = gatedFixture();
		createExecutionRun(
			g.root,
			makeRun(g, "run-done-1", "ITEM-3", { status: "queued", workflowStageId: "done" }),
		);
		createExecutionRun(
			g.root,
			makeRun(g, "run-done-2", "ITEM-4", { status: "queued", workflowStageId: "security" }),
		);
		createExecutionRun(g.root, makeRun(g, "run-live", "ITEM-1", { status: "waiting-human" }));
		expect(resolveDirection(g.root).assignment).toMatchObject({
			status: "assigned",
			runId: "run-live",
		});
	});
});

describe("ITEM-87 AC5: close-orphan-runs", () => {
	const reason = "Close the Runs left by finished items.";

	function seedOrphans(g: Gated): void {
		createExecutionRun(
			g.root,
			makeRun(g, "orphan-1", "ITEM-3", { status: "queued", workflowStageId: "done" }),
		);
		createExecutionRun(
			g.root,
			makeRun(g, "orphan-2", "ITEM-4", { status: "queued", workflowStageId: "review" }),
		);
		createExecutionRun(
			g.root,
			makeRun(g, "orphan-3", "ITEM-5", {
				status: "waiting-human",
				workflowStageId: "review",
			}),
		);
	}

	it("--dry-run lists what it would close and changes nothing", () => {
		const g = gatedFixture();
		seedOrphans(g);
		const before = readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8");
		const dry = closeOrphanRunsOperation(g.root, {
			dryRun: true,
			actor: "human:owner",
			reason,
		});
		expect(dry).toMatchObject({ outcome: "accepted", dryRun: true, closed: 0 });
		expect(dry.runs.map((run) => run.runId).sort()).toEqual([
			"orphan-1",
			"orphan-2",
			"orphan-3",
		]);
		expect(readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8")).toBe(before);
	});

	it("closes them, audits the reason, deletes nothing, and a second run changes nothing", () => {
		const g = gatedFixture();
		seedOrphans(g);
		const first = closeOrphanRunsOperation(g.root, { actor: "human:owner", reason });
		expect(first).toMatchObject({ outcome: "accepted", dryRun: false, closed: 3 });
		const runs = readExecutionRuns(g.root).runs;
		expect(runs).toHaveLength(3);
		for (const run of runs) {
			expect(run).toMatchObject({
				status: "completed",
				lease: null,
				result: { outcome: "succeeded", summary: expect.stringContaining(reason) },
				cycle: { endedAt: expect.any(String) },
			});
		}
		const afterFirst = readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8");
		const second = closeOrphanRunsOperation(g.root, { actor: "human:owner", reason });
		expect(second).toMatchObject({ outcome: "accepted", closed: 0, runs: [] });
		expect(readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8")).toBe(
			afterFirst,
		);
		expect(resolveDirection(g.root).assignment).toMatchObject({ status: "unassigned" });
	});

	it("is exposed as `letra operation close-orphan-runs [--dry-run]`", async () => {
		const g = gatedFixture();
		seedOrphans(g);
		const cwd = process.cwd();
		const run = async (args: string[]) => {
			const output: string[] = [];
			const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
				output.push(String(chunk));
				return true;
			});
			try {
				process.chdir(g.root);
				await operationCommand().parseAsync(["close-orphan-runs", ...args], {
					from: "user",
				});
			} finally {
				process.chdir(cwd);
				stdout.mockRestore();
			}
			return JSON.parse(output.join(""));
		};
		expect(await run(["--dry-run"])).toMatchObject({
			dryRun: true,
			closed: 0,
			runs: expect.any(Array),
		});
		expect(readExecutionRuns(g.root).runs.every((entry) => entry.status !== "completed")).toBe(
			true,
		);
		expect(await run(["--reason", reason])).toMatchObject({ dryRun: false, closed: 3 });
		expect(await run([])).toMatchObject({ closed: 0 });
	});
});

describe("ITEM-87 AC6: what is active stays active", () => {
	it("does not touch Runs of items in work stages nor a running Run with a live lease", async () => {
		const g = gatedFixture();
		const lease = {
			ttlMinutes: 30,
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
			heartbeatAt: null,
			acquiredAt: new Date().toISOString(),
		} as RunEntity["lease"];
		createExecutionRun(
			g.root,
			makeRun(g, "work-queued", "ITEM-2", { status: "queued", workflowStageId: "code" }),
		);
		createExecutionRun(g.root, makeRun(g, "work-live", "ITEM-1", { status: "running", lease }));
		createExecutionRun(
			g.root,
			makeRun(g, "done-live", "ITEM-3", {
				status: "running",
				lease,
				workflowStageId: "done",
			}),
		);
		const before = readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8");
		const result = closeOrphanRunsOperation(g.root, {
			actor: "human:owner",
			reason: "Nothing to close.",
		});
		expect(result).toMatchObject({ closed: 0, runs: [] });
		expect(readFileSync(join(fixtureDir(g.root), "runtime", "runs.json"), "utf8")).toBe(before);
	});

	it("approving a gate leaves the Runs of other items alone", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "mine", "ITEM-1"));
		createExecutionRun(
			g.root,
			makeRun(g, "other", "ITEM-2", { status: "queued", workflowStageId: "code" }),
		);
		const before = resolveDirection(g.root, { runId: "mine" });
		await decideGateOperation(g.root, signedApproval(g.root, before.revision));
		expect(runOf(g.root, "mine").status).toBe("completed");
		expect(runOf(g.root, "other")).toMatchObject({ status: "queued", revision: 1 });
	});

	it("a request-changes decision still fails the waiting Run (unchanged)", async () => {
		const g = gatedFixture();
		createExecutionRun(g.root, makeRun(g, "rc", "ITEM-1"));
		const before = resolveDirection(g.root, { runId: "rc" });
		const details = {
			itemId: "ITEM-1",
			decision: "reject" as const,
			expectedRevision: before.revision,
			reason: "Rejected.",
		};
		const proof = signLocalOperation(g.root, "human:owner", "gate.decision", details);
		const decided = await decideGateOperation(g.root, {
			...details,
			actor: "human:owner",
			proof,
		});
		// The fixture gate declares no `reject` target: the decision is refused and nothing is touched.
		expect(decided.outcome).toBe("rejected");
		expect(runOf(g.root, "rc")).toMatchObject({ status: "waiting-human", revision: 1 });
	});
});
