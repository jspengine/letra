import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEntity } from "@letra/types";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDirection } from "../agent-direction/service.js";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import type { Workflow } from "../commands/flow-init.js";
import { createExecutionRun } from "../execution-runs/store.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { signLocalOperation } from "../identity/signing.js";
import { closeSessionLogHandles } from "../session-log.js";
import { createFileStore } from "../storage/files/file-store.js";
import { sqliteStoreFactory, useOperationalStore } from "../storage/index.js";
import type { OperationalStore } from "../storage/operational-store.js";
import { publishSigned } from "../test/publish-signed.js";
import { fixtureDir } from "../test/workspace-fixture.js";
import { createWorkflowDefinition } from "../workflow-versions/service.js";
import { clearWorkspaceCache, resolveWorkspaceRoot } from "../workspace/resolver.js";
import { decideGateOperation, requestPassageOperation } from "./service.js";

// ITEM-141 AC10 (review R2, finding 1): passage and gate decision built their
// change on the workflow read before the store's write lock and wrote that whole
// workflow inside the transaction. The direction compared under the lock is
// scoped to the operation's item, so a change another session committed to a
// different item in between was silently overwritten (the same defect AC8 fixed
// in the claim). These tests commit such a change at the exact point between
// the operation's reads and its locked transaction.

const CONCURRENT = "CONCURRENT UPDATE MUST SURVIVE";
const roots: string[] = [];
let restoreStore: (() => void) | null = null;

afterEach(() => {
	setHumanPresenceConfirmerForTests(null);
	restoreStore?.();
	restoreStore = null;
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Gated {
	root: string;
	versionId: string;
}

/** Bench fixture plus a published workflow: `qa` passes into `done`, `review` has a human gate approving into `done`. */
function gatedFixture(itemOne: Record<string, unknown>): Gated {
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
		if (item.id === FIXTURE_ITEM_ID || item.id === FIXTURE_REFUSAL_ITEM_ID) {
			item.workflowVersionId = published.id;
			item.workflowVersionNumber = published.number;
		}
	}
	Object.assign(
		workflow.items.find((item: { id: string }) => item.id === FIXTURE_ITEM_ID),
		itemOne,
	);
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
	return { root, versionId: published.id };
}

function makeRun(g: Gated, id: string, patch: Partial<RunEntity>): RunEntity {
	const now = new Date().toISOString();
	return {
		id,
		workspaceId: resolveWorkspaceRoot(g.root).workspaceRoot,
		itemId: FIXTURE_ITEM_ID,
		binding: {
			actorId: "reviewer",
			identityId: "reviewer",
			roleId: "reviewer",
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

type Concurrent = (workflow: Workflow) => void;

/** Another session edits ITEM-2 (AC10). */
const editOtherItem: Concurrent = (workflow) => {
	itemOf(workflow, FIXTURE_REFUSAL_ITEM_ID).description = CONCURRENT;
};

/** Another session edits only the tasks of ITEM-1, which the direction revision does not cover (AC12). */
const editOwnTasks: Concurrent = (workflow) => {
	itemOf(workflow, FIXTURE_ITEM_ID).tasks = [{ id: "T1", description: CONCURRENT, done: true }];
};

/** Another session changes a field the passage also changes: a real conflict (AC12). */
const editPassageField: Concurrent = (workflow) => {
	itemOf(workflow, FIXTURE_ITEM_ID).repetitionState = {
		CONCURRENT: 1,
	} as unknown as NonNullable<Workflow["items"][number]["repetitionState"]>;
};

/** Another session sets the handoff of ITEM-1, which the gate decision also sets: a real conflict (AC12). */
const editGateField: Concurrent = (workflow) => {
	itemOf(workflow, FIXTURE_ITEM_ID).handoff = {
		from: "human:other",
		to: "reviewer",
		summary: CONCURRENT,
		at: new Date().toISOString(),
	} as unknown as NonNullable<Workflow["items"][number]["handoff"]>;
};

function itemOf(workflow: Workflow, id: string): Workflow["items"][number] {
	return workflow.items.find((item) => item.id === id)!;
}

/**
 * Moves the fixture state into a SQLite store whose `apply` commits `concurrent`
 * right before the operation's locked transaction. That transaction is
 * recognised by a marker of its `decide`; any other write goes straight through.
 */
function interleaveBefore(
	root: string,
	marker: string,
	concurrent: Concurrent,
): { db: OperationalStore; injected: () => boolean } {
	const db = sqliteStoreFactory(root);
	const seed = createFileStore(root).read();
	db.apply({ decide: () => ({ result: null, workflow: seed.workflow!, runs: seed.runs }) });
	let injected = false;
	const store: OperationalStore = {
		...db,
		apply(change) {
			if (!injected && String(change.decide).includes(marker)) {
				injected = true;
				db.apply({
					decide(current) {
						concurrent(current.workflow!);
						return { result: null, workflow: current.workflow! };
					},
				});
			}
			return db.apply(change);
		},
	};
	restoreStore = useOperationalStore(() => store);
	return { db, injected: () => injected };
}

/** ITEM-1 in `qa`, claimed by the reviewer with a running Run, passing into the final stage. */
function passage(concurrent: Concurrent) {
	const g = gatedFixture({
		stage: "qa",
		claimedBy: "reviewer",
		claimExecutorId: "codex",
		claimCapability: "review_code",
		claimExpiresAt: new Date(Date.now() + 600_000).toISOString(),
	});
	createExecutionRun(
		g.root,
		makeRun(g, "run-pass", {
			status: "running",
			workflowStageId: "qa",
			lease: {
				ttlMinutes: 30,
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
				heartbeatAt: null,
				acquiredAt: new Date().toISOString(),
			} as RunEntity["lease"],
		}),
	);
	const { db, injected } = interleaveBefore(g.root, "closedByPassage", concurrent);
	const revision = resolveDirection(g.root, { runId: "run-pass" }).revision;
	const result = requestPassageOperation(g.root, {
		itemId: FIXTURE_ITEM_ID,
		targetStageId: "done",
		to: "reviewer",
		actor: "reviewer",
		executorId: "codex",
		runId: "run-pass",
		summary: "All done",
		evidence: ["tests passed"],
		expectedRevision: revision,
		reason: "ITEM-141 AC10/AC12",
	});
	return { result, db, injected, runId: "run-pass" };
}

/** ITEM-1 in `review`, waiting on the human gate, approved into the final stage. */
async function gateApproval(concurrent: Concurrent) {
	const g = gatedFixture({ stage: "review" });
	createExecutionRun(g.root, makeRun(g, "run-gate", {}));
	const { db, injected } = interleaveBefore(g.root, "closedRuns.get", concurrent);
	const expectedRevision = resolveDirection(g.root, { runId: "run-gate" }).revision;
	const details = {
		itemId: FIXTURE_ITEM_ID,
		decision: "approve" as const,
		expectedRevision,
		reason: "ITEM-141 AC10/AC12",
	};
	const result = await decideGateOperation(g.root, {
		...details,
		actor: "human:owner",
		proof: signLocalOperation(g.root, "human:owner", "gate.decision", details),
	});
	return { result, db, injected, runId: "run-gate" };
}

/** Item and Run agree: the item reached `done` without its claim, and its Run closed there. */
function expectClosedTogether(db: OperationalStore, runId: string) {
	const state = db.read();
	const moved = itemOf(state.workflow!, FIXTURE_ITEM_ID);
	expect(moved.stage).toBe("done");
	expect(moved.claimedBy).toBeUndefined();
	expect(state.runs.find((run) => run.id === runId)).toMatchObject({
		status: "completed",
		workflowStageId: "done",
	});
	return state;
}

describe("ITEM-141 AC10 — passage and gate decision keep changes committed to other items", () => {
	it("a passage does not overwrite a change to ITEM-2 committed before its transaction", async () => {
		const { result, db, injected, runId } = passage(editOtherItem);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "accepted" });
		const state = expectClosedTogether(db, runId);
		expect(itemOf(state.workflow!, FIXTURE_REFUSAL_ITEM_ID).description).toBe(CONCURRENT);
		expect(itemOf(state.workflow!, FIXTURE_ITEM_ID).handoff).toMatchObject({
			from: "reviewer",
			to: "reviewer",
		});
	});

	it("a gate decision does not overwrite a change to ITEM-2 committed before its transaction", async () => {
		const { result, db, injected, runId } = await gateApproval(editOtherItem);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		const state = expectClosedTogether(db, runId);
		expect(itemOf(state.workflow!, FIXTURE_REFUSAL_ITEM_ID).description).toBe(CONCURRENT);
		expect(state.runs.find((run) => run.id === runId)!.gateDecisions).toMatchObject([
			{ gateId: "human-review", decision: "approve" },
		]);
	});
});

// ITEM-141 AC12 (review R3, finding 1): the operation replaced its whole item with
// the copy read before the lock. A field the transition does not change and the
// direction revision does not cover (`tasks`) was lost when edited meanwhile.
describe("ITEM-141 AC12 — passage and gate decision keep concurrent edits of their own item", () => {
	it("a passage keeps tasks of ITEM-1 committed before its transaction", async () => {
		const { result, db, injected, runId } = passage(editOwnTasks);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "accepted" });
		const state = expectClosedTogether(db, runId);
		expect(itemOf(state.workflow!, FIXTURE_ITEM_ID).tasks).toEqual([
			{ id: "T1", description: CONCURRENT, done: true },
		]);
	});

	it("a gate decision keeps tasks of ITEM-1 committed before its transaction", async () => {
		const { result, db, injected, runId } = await gateApproval(editOwnTasks);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		const state = expectClosedTogether(db, runId);
		expect(itemOf(state.workflow!, FIXTURE_ITEM_ID).tasks).toEqual([
			{ id: "T1", description: CONCURRENT, done: true },
		]);
	});

	it("a passage refuses a concurrent change to a field it also changes, and writes nothing", async () => {
		const { result, db, injected, runId } = passage(editPassageField);

		expect(injected()).toBe(true);
		expectAuditedConflict(result);
		const state = db.read();
		const item = itemOf(state.workflow!, FIXTURE_ITEM_ID);
		// The concurrent change stays; nothing of the passage landed, item or Run.
		expect(item.repetitionState).toEqual({ CONCURRENT: 1 });
		expect(item).toMatchObject({ stage: "qa", claimedBy: "reviewer" });
		expect(state.runs.find((run) => run.id === runId)).toMatchObject({
			status: "running",
			workflowStageId: "qa",
		});
	});

	it("a gate decision refuses a concurrent change to a field it also changes, and writes nothing", async () => {
		const { result, db, injected, runId } = await gateApproval(editGateField);

		expect(injected()).toBe(true);
		expectAuditedConflict(result);
		const state = db.read();
		const item = itemOf(state.workflow!, FIXTURE_ITEM_ID);
		expect(item.stage).toBe("review");
		expect(item.handoff).toMatchObject({ summary: CONCURRENT });
		expect(state.runs.find((run) => run.id === runId)).toMatchObject({
			status: "waiting-human",
			gateDecisions: [],
		});
	});
});

/** R4 finding 3: passage and gate answer a conflict the same way, audited and with the direction to read again. */
function expectAuditedConflict(result: {
	auditId: string;
	reasonCode: string;
	nextCommand?: string;
}) {
	expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ITEM_CHANGED_CONCURRENTLY" });
	expect(result.auditId).not.toBe("not-committed");
	expect(result.nextCommand).toContain("letra direction");
}
