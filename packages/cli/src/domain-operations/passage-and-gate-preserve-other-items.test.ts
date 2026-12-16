import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEntity } from "@letra/types";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDirection } from "../agent-direction/service.js";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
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

/**
 * Moves the fixture state into a SQLite store whose `apply` commits a change to
 * ITEM-2 right before the operation's locked transaction. That transaction is
 * recognised by a marker of its `decide`; any other write goes straight through.
 */
function interleaveBefore(
	root: string,
	marker: string,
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
						const other = current.workflow!.items.find(
							(item) => item.id === FIXTURE_REFUSAL_ITEM_ID,
						)!;
						other.description = CONCURRENT;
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

describe("ITEM-141 AC10 — passage and gate decision keep changes committed to other items", () => {
	it("a passage does not overwrite a change to ITEM-2 committed before its transaction", async () => {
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
		const { db, injected } = interleaveBefore(g.root, "closedByPassage");
		const revision = resolveDirection(g.root, { runId: "run-pass" }).revision;

		const passage = requestPassageOperation(g.root, {
			itemId: FIXTURE_ITEM_ID,
			targetStageId: "done",
			to: "reviewer",
			actor: "reviewer",
			executorId: "codex",
			runId: "run-pass",
			summary: "All done",
			evidence: ["tests passed"],
			expectedRevision: revision,
			reason: "ITEM-141 AC10",
		});

		expect(injected()).toBe(true);
		expect(passage).toMatchObject({ outcome: "accepted" });
		const state = db.read();
		const items = state.workflow!.items;
		expect(items.find((item) => item.id === FIXTURE_REFUSAL_ITEM_ID)!.description).toBe(
			CONCURRENT,
		);
		// Item and Run agree: the item moved, its claim is gone, and its Run closed in the same stage.
		const moved = items.find((item) => item.id === FIXTURE_ITEM_ID)!;
		expect(moved.stage).toBe("done");
		expect(moved.claimedBy).toBeUndefined();
		expect(moved.handoff).toMatchObject({ from: "reviewer", to: "reviewer" });
		expect(state.runs.find((run) => run.id === "run-pass")).toMatchObject({
			status: "completed",
			workflowStageId: moved.stage,
		});
	});

	it("a gate decision does not overwrite a change to ITEM-2 committed before its transaction", async () => {
		const g = gatedFixture({ stage: "review" });
		createExecutionRun(g.root, makeRun(g, "run-gate", {}));
		const { db, injected } = interleaveBefore(g.root, "closedRuns.get");
		const expectedRevision = resolveDirection(g.root, { runId: "run-gate" }).revision;
		const details = {
			itemId: FIXTURE_ITEM_ID,
			decision: "approve" as const,
			expectedRevision,
			reason: "ITEM-141 AC10",
		};

		const decided = await decideGateOperation(g.root, {
			...details,
			actor: "human:owner",
			proof: signLocalOperation(g.root, "human:owner", "gate.decision", details),
		});

		expect(injected()).toBe(true);
		expect(decided).toMatchObject({
			outcome: "accepted",
			reasonCode: "GATE_DECISION_RECORDED",
		});
		const state = db.read();
		const items = state.workflow!.items;
		expect(items.find((item) => item.id === FIXTURE_REFUSAL_ITEM_ID)!.description).toBe(
			CONCURRENT,
		);
		const decidedItem = items.find((item) => item.id === FIXTURE_ITEM_ID)!;
		expect(decidedItem.stage).toBe("done");
		expect(state.runs.find((run) => run.id === "run-gate")).toMatchObject({
			status: "completed",
			workflowStageId: decidedItem.stage,
			gateDecisions: [{ gateId: "human-review", decision: "approve" }],
		});
	});
});
