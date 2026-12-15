import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import { closeSessionLogHandles } from "../session-log.js";
import { createFileStore } from "../storage/files/file-store.js";
import { sqliteStoreFactory, useOperationalStore } from "../storage/index.js";
import type { OperationalStore } from "../storage/operational-store.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { claimOperation, directionForOperation } from "./service.js";

// ITEM-141 AC8 (review R1, finding 1): the claim used to build its change on the
// workflow it read before taking the write lock and to save that whole workflow
// inside the transaction. The direction it compares under the lock is scoped to
// the claimed item, so a change another session committed to a different item
// in between was silently overwritten. These tests commit such a change at the
// exact point between the claim's first read and its locked transaction.

const failRunWrite = { next: false };
vi.mock("../execution-runs/store.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../execution-runs/store.js")>();
	return {
		...original,
		createExecutionRun: (...args: Parameters<typeof original.createExecutionRun>) => {
			if (failRunWrite.next) {
				failRunWrite.next = false;
				throw new Error("EPERM: simulated Run write failure");
			}
			return original.createExecutionRun(...args);
		},
	};
});

const CONCURRENT = "CONCURRENT UPDATE MUST SURVIVE";
const roots: string[] = [];
let restoreStore: (() => void) | null = null;

afterEach(() => {
	failRunWrite.next = false;
	restoreStore?.();
	restoreStore = null;
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A SQLite workspace whose store commits a change to ITEM-2 right before the
 * claim's locked transaction starts. The claim's transaction is recognised by the
 * direction check it runs under the lock; any other write goes straight through.
 */
function workspaceWithInterleavedWrite(): { root: string; db: OperationalStore; injected: () => boolean } {
	const root = createBenchFixture();
	roots.push(root);
	const db = sqliteStoreFactory(root);
	const seed = createFileStore(root).read();
	db.apply({ decide: () => ({ result: null, workflow: seed.workflow!, runs: seed.runs }) });
	let injected = false;
	const store: OperationalStore = {
		...db,
		apply(change) {
			if (!injected && String(change.decide).includes("lockedDirection")) {
				injected = true;
				db.apply({
					decide(current) {
						const other = current.workflow!.items.find((item) => item.id === FIXTURE_REFUSAL_ITEM_ID)!;
						other.description = CONCURRENT;
						return { result: null, workflow: current.workflow! };
					},
				});
			}
			return db.apply(change);
		},
	};
	restoreStore = useOperationalStore(() => store);
	return { root, db, injected: () => injected };
}

function claim(root: string) {
	return claimOperation(root, {
		itemId: FIXTURE_ITEM_ID,
		actor: "implementer",
		executorId: "bench",
		capability: "write_code",
		reason: "ITEM-141 AC8",
		expectedRevision: directionForOperation(root, { itemId: FIXTURE_ITEM_ID }).revision,
	});
}

describe("ITEM-141 AC8 — the claim keeps changes committed to other items", () => {
	it("an accepted claim does not overwrite a change to ITEM-2 committed before its transaction", async () => {
		const { root, db, injected } = workspaceWithInterleavedWrite();

		const result = await claim(root);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		const state = db.read();
		const items = state.workflow!.items;
		expect(items.find((item) => item.id === FIXTURE_REFUSAL_ITEM_ID)!.description).toBe(CONCURRENT);
		// Item and Run agree: the claimed item has its claim, and its open Run is bound to it.
		const claimed = items.find((item) => item.id === FIXTURE_ITEM_ID)!;
		expect(claimed).toMatchObject({ claimedBy: "implementer", claimExecutorId: "bench" });
		const openRuns = state.runs.filter((run) => run.itemId === FIXTURE_ITEM_ID && run.status === "running");
		expect(openRuns).toHaveLength(1);
		expect(openRuns[0]!.binding).toMatchObject({ actorId: "implementer", executorId: "bench" });
		expect(openRuns[0]!.workflowStageId).toBe(claimed.stage);
	});

	it("undoing a claim whose Run could not be written does not undo the change to ITEM-2", async () => {
		const { root, db, injected } = workspaceWithInterleavedWrite();
		failRunWrite.next = true;

		const result = await claim(root);

		expect(injected()).toBe(true);
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "RUN_CLAIM_WRITE_FAILED" });
		const items = db.read().workflow!.items;
		expect(items.find((item) => item.id === FIXTURE_REFUSAL_ITEM_ID)!.description).toBe(CONCURRENT);
		expect(items.find((item) => item.id === FIXTURE_ITEM_ID)!.claimedBy).toBeUndefined();
	});
});
