/**
 * ITEM-140 AC2/AC3: the contract every adapter of the operational store
 * passes. One suite, parametrized by adapter:
 *
 *   describeOperationalStoreContract("sqlite", () => ({ store: createSqliteStore(dbPath), cleanup }));
 *
 * To plug in a new adapter (ITEM-141), add one line to
 * `storage/store-contract.test.ts` and one to `storage/operations-contract.test.ts`.
 */
import type { RunEntity } from "@letra/types";
import { afterEach, describe, expect, it } from "vitest";
import type { Item, Workflow } from "../../commands/flow-init.js";
import type { AuditEntry, OperationalStore } from "../operational-store.js";
import { StorageError, stateRevision } from "../operational-store.js";

export interface StoreUnderTest {
	store: OperationalStore;
	/** A second handle on the same state, as another process would open it. Defaults to `store`. */
	reopen?: () => OperationalStore;
	cleanup?: () => void;
}

const STAMP = "2026-12-10T12:00:00.000Z";

export function workflowWith(items: Partial<Item>[] = []): Workflow {
	return {
		version: "1.0",
		name: "Contract",
		createdAt: STAMP,
		updatedAt: STAMP,
		stages: [
			{ id: "code", name: "Code", order: 0, zone: "flow" },
			{ id: "review", name: "Review", order: 1, zone: "flow" },
		],
		items: items.map((item, index) => ({
			id: `ITEM-${index + 1}`,
			description: `Item ${index + 1}`,
			stage: "code",
			createdAt: STAMP,
			...item,
		})) as Item[],
		tools: [],
	} as Workflow;
}

export function runFor(itemId: string, overrides: Partial<RunEntity> = {}): RunEntity {
	return {
		id: `run-${itemId}`,
		workspaceId: "ws-contract",
		itemId,
		status: "running",
		binding: {
			actorId: "implementer",
			identityId: "agent:implementer",
			roleId: "implementer",
			executorId: "codex",
		},
		authorization: {
			actorId: "implementer",
			referenceId: "ref",
			revision: "sha256:0",
			grantedAt: STAMP,
		},
		workflowVersionId: "flow@1",
		cycle: { number: 1, startedAt: STAMP, endedAt: null },
		lease: { expiresAt: "2026-12-10T13:00:00.000Z", heartbeatAt: null, ttlMinutes: 60 },
		directionRevision: "sha256:0",
		revision: 1,
		createdAt: STAMP,
		updatedAt: STAMP,
		...overrides,
	} as RunEntity;
}

export function auditEntry(id: string, overrides: Partial<AuditEntry> = {}): AuditEntry {
	return {
		id,
		timestamp: STAMP,
		action: "decision",
		description: `entry ${id}`,
		itemId: "ITEM-1",
		acId: null,
		details: {},
		level: "info",
		...overrides,
	};
}

/** Claims the item for `actor` until `expiresAt`, refusing a live claim of someone else. */
function claim(
	store: OperationalStore,
	actor: string,
	expiresAt: string,
	expectedRevision?: string,
): string {
	return store.apply({
		expectedRevision,
		decide: (current) => {
			const workflow = current.workflow as Workflow;
			const item = workflow.items[0] as Item;
			if (item.claimedBy && item.claimedBy !== actor) throw new Error("CLAIMED");
			item.claimedBy = actor;
			item.claimExpiresAt = expiresAt;
			return { result: actor, workflow };
		},
	});
}

function conflictOf(action: () => unknown): StorageError | null {
	try {
		action();
	} catch (error) {
		if (error instanceof StorageError) return error;
		throw error;
	}
	return null;
}

export function describeOperationalStoreContract(name: string, open: () => StoreUnderTest): void {
	describe(`operational store contract: ${name}`, () => {
		const opened: StoreUnderTest[] = [];
		const fresh = (): StoreUnderTest => {
			const subject = open();
			opened.push(subject);
			return subject;
		};
		afterEach(() => {
			for (const subject of opened.splice(0)) subject.cleanup?.();
		});

		it("starts empty, with the revision of the empty state", () => {
			const { store } = fresh();
			const snapshot = store.read();
			expect(snapshot.workflow).toBeNull();
			expect(snapshot.runs).toEqual([]);
			expect(snapshot.revision).toBe(stateRevision({ workflow: null, runs: [] }));
			expect(snapshot.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
			expect(store.audit()).toEqual([]);
			expect(store.recall("missing")).toBeNull();
			expect(store.readDocument("reports/security/ITEM-1.json")).toBeNull();
		});

		it("applies workflow and Runs together and returns the decision's result", () => {
			const { store, reopen } = fresh();
			const workflow = workflowWith([{}]);
			const result = store.apply({
				decide: () => ({ result: "done", workflow, runs: [runFor("ITEM-1")] }),
			});
			expect(result).toBe("done");
			for (const handle of [store, reopen?.() ?? store]) {
				const snapshot = handle.read();
				expect(snapshot.workflow).toEqual(workflow);
				expect(snapshot.runs).toEqual([runFor("ITEM-1")]);
				expect(snapshot.revision).toBe(
					stateRevision({ workflow, runs: [runFor("ITEM-1")] }),
				);
			}
		});

		it("computes the revision from content only (sha256 of canonical JSON)", () => {
			const { store } = fresh();
			const workflow = workflowWith([{}]);
			store.apply({ decide: () => ({ result: null, workflow }) });
			const reordered = Object.fromEntries(
				Object.entries(workflow).reverse(),
			) as unknown as Workflow;
			expect(stateRevision({ workflow: reordered, runs: [] })).toBe(store.read().revision);
		});

		it("refuses a stale expectedRevision with REVISION_CONFLICT and writes nothing", () => {
			const { store } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			const stale = store.read().revision;
			store.apply({
				decide: (current) => ({
					result: null,
					workflow: { ...(current.workflow as Workflow), name: "Changed" },
				}),
			});
			const before = store.read();
			const error = conflictOf(() =>
				store.apply({
					expectedRevision: stale,
					decide: () => ({
						result: null,
						workflow: workflowWith([]),
						audit: [auditEntry("lost")],
					}),
				}),
			);
			expect(error?.code).toBe("REVISION_CONFLICT");
			expect(error?.message).toMatch(/^WORKSPACE_TRANSACTION_CAS_CONFLICT/);
			expect(store.read().revision).toBe(before.revision);
			expect(store.audit()).toEqual([]);
		});

		it("gives one claim to two writers that read the same revision", () => {
			const { store, reopen } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			const seen = store.read().revision;
			const other = reopen?.() ?? store;
			expect(claim(store, "agent:a", "2026-12-10T13:00:00.000Z", seen)).toBe("agent:a");
			expect(
				conflictOf(() => claim(other, "agent:b", "2026-12-10T13:00:00.000Z", seen))?.code,
			).toBe("REVISION_CONFLICT");
			expect((store.read().workflow as Workflow).items[0]?.claimedBy).toBe("agent:a");
		});

		it("keeps the claim deadline exactly as written", () => {
			const { store, reopen } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			claim(store, "agent:a", "2026-12-10T12:30:00.000Z");
			const item = ((reopen?.() ?? store).read().workflow as Workflow).items[0] as Item;
			expect(item.claimExpiresAt).toBe("2026-12-10T12:30:00.000Z");
			expect(item.claimedBy).toBe("agent:a");
		});

		it("writes nothing when decide throws: state, audit, documents, idempotency", () => {
			const { store } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			const before = store.read().revision;
			expect(() =>
				store.apply({
					decide: () => {
						throw new Error("DIRECTION_STALE");
					},
				}),
			).toThrow("DIRECTION_STALE");
			expect(store.read().revision).toBe(before);
			expect(store.audit()).toEqual([]);
			expect(store.recall("key")).toBeNull();
		});

		it("treats a decision with only a result as a read: nothing is written", () => {
			const { store } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			const before = store.read().revision;
			const seen = store.apply({
				decide: (current) => ({ result: (current.workflow as Workflow).items.length }),
			});
			expect(seen).toBe(1);
			expect(store.read().revision).toBe(before);
			expect(store.audit()).toEqual([]);
		});

		it("records the idempotency record with the state and recalls it", () => {
			const { store, reopen } = fresh();
			const record = {
				fingerprint: "abc",
				result: { outcome: "accepted", reasonCode: "OK" },
			};
			store.apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([{}]),
					remember: { key: "op-1", record },
				}),
			});
			expect((reopen?.() ?? store).recall("op-1")).toEqual(record);
			expect(store.recall("op-2")).toBeNull();
		});

		it("appends the audit of a change once, even when the same transaction is applied again", () => {
			const { store } = fresh();
			const entry = auditEntry("log-1");
			const change = {
				transactionId: "tx-1",
				decide: () => ({ result: null, workflow: workflowWith([{}]), audit: [entry] }),
			};
			store.apply(change);
			store.apply(change);
			expect(store.audit()).toEqual([entry]);
		});

		it("appends audit outside a change, oldest first", () => {
			const { store, reopen } = fresh();
			const first = auditEntry("log-1", { timestamp: "2026-12-10T12:00:00.000Z" });
			const second = auditEntry("log-2", { timestamp: "2026-12-10T12:00:01.000Z" });
			store.appendAudit([first]);
			store.appendAudit([second]);
			expect((reopen?.() ?? store).audit()).toEqual([first, second]);
		});

		it("stores documents with the change and reads them back by key", () => {
			const { store, reopen } = fresh();
			store.apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([{}]),
					documents: { "reports/security/ITEM-1.json": '{"ok":true}\n' },
				}),
			});
			expect((reopen?.() ?? store).readDocument("reports/security/ITEM-1.json")).toBe(
				'{"ok":true}\n',
			);
		});

		it("hands out copies: changing a read snapshot changes nothing stored", () => {
			const { store } = fresh();
			store.apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([{}]),
					runs: [runFor("ITEM-1")],
				}),
			});
			const before = store.read().revision;
			const snapshot = store.read();
			(snapshot.workflow as Workflow).name = "mutated";
			snapshot.runs.push(runFor("ITEM-2"));
			expect(store.read().revision).toBe(before);
		});

		it("serializes writers: a change from outside an exclusive hold is refused BUSY, inside it re-enters", async () => {
			const { store } = fresh();
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered!: () => void;
			const inside = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const held = store.exclusive(async () => {
				store.apply({
					decide: (current) => ({
						result: null,
						workflow: { ...(current.workflow as Workflow), name: "inside" },
					}),
				});
				entered();
				await gate;
				return "held";
			});
			await inside;
			const busy = await new Promise<StorageError | null>((resolve) => {
				setImmediate(() =>
					resolve(
						conflictOf(() =>
							store.apply({
								decide: () => ({ result: null, workflow: workflowWith([]) }),
							}),
						),
					),
				);
			});
			expect(busy?.code).toBe("BUSY");
			expect(busy?.message).toMatch(/^WORKSPACE_TRANSACTION_BUSY/);
			expect((store.read().workflow as Workflow).name).toBe("inside");
			release();
			await expect(held).resolves.toBe("held");
			store.apply({ decide: () => ({ result: null, workflow: workflowWith([]) }) });
			expect((store.read().workflow as Workflow).items).toEqual([]);
		});
	});
}
