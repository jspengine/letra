/**
 * ITEM-140: the in-memory adapter of the operational store. Same contract as
 * the file adapter (see `contract/store-contract.ts`); state lives in this
 * process only. Used by tests and by the parametrized operation suite.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RunEntity } from "@letra/types";
import type { Workflow } from "../commands/flow-init.js";
import {
	type AuditEntry,
	BUSY_MESSAGE,
	CONFLICT_MESSAGE,
	type IdempotencyRecord,
	type OperationalState,
	type OperationalStore,
	type StateChange,
	type StateSnapshot,
	StorageError,
	stateRevision,
} from "./operational-store.js";

export interface MemoryStoreSeed {
	workflow?: Workflow | null;
	runs?: RunEntity[];
	documents?: Record<string, string>;
	audit?: AuditEntry[];
	idempotency?: Record<string, IdempotencyRecord>;
}

export function createMemoryStore(seed: MemoryStoreSeed = {}): OperationalStore {
	let state: OperationalState = {
		workflow: seed.workflow ? structuredClone(seed.workflow) : null,
		runs: structuredClone(seed.runs ?? []),
	};
	let revision = stateRevision(state);
	const documents = new Map(Object.entries(seed.documents ?? {}));
	const audit: AuditEntry[] = structuredClone(seed.audit ?? []);
	const auditedTransactions = new Set<string>();
	const idempotency = new Map(Object.entries(structuredClone(seed.idempotency ?? {})));
	const owner = new AsyncLocalStorage<symbol>();
	let holder: symbol | null = null;
	let queue: Promise<unknown> = Promise.resolve();

	const insideHold = () => holder !== null && owner.getStore() === holder;

	const snapshot = (): StateSnapshot => ({ ...structuredClone(state), revision });

	function applyUnlocked<T>(change: StateChange<T>): T {
		if (change.expectedRevision !== undefined && change.expectedRevision !== revision) {
			throw new StorageError("REVISION_CONFLICT", CONFLICT_MESSAGE);
		}
		const decision = change.decide(snapshot());
		const transactionId = change.transactionId ?? randomUUID();
		const next: OperationalState = {
			workflow:
				decision.workflow !== undefined
					? structuredClone(decision.workflow)
					: state.workflow,
			runs: decision.runs !== undefined ? structuredClone(decision.runs) : state.runs,
		};
		state = next;
		revision = stateRevision(next);
		for (const [key, contents] of Object.entries(decision.documents ?? {}))
			documents.set(key, contents);
		if (decision.audit?.length && !auditedTransactions.has(transactionId)) {
			audit.push(...structuredClone(decision.audit));
			auditedTransactions.add(transactionId);
		}
		if (decision.remember)
			idempotency.set(decision.remember.key, structuredClone(decision.remember.record));
		return decision.result;
	}

	return {
		read: snapshot,
		apply<T>(change: StateChange<T>): T {
			if (holder !== null && !insideHold())
				throw new StorageError("BUSY", BUSY_MESSAGE, "this-process");
			return applyUnlocked(change);
		},
		recall(key) {
			const record = idempotency.get(key);
			return record ? structuredClone(record) : null;
		},
		audit: () => structuredClone(audit),
		appendAudit(entries) {
			audit.push(...structuredClone(entries));
		},
		readDocument: (key) => documents.get(key) ?? null,
		async exclusive<T>(action: () => Promise<T>): Promise<T> {
			if (insideHold()) return action();
			const previous = queue;
			let release!: () => void;
			queue = new Promise<void>((resolve) => {
				release = resolve;
			});
			await previous;
			const token = Symbol("exclusive");
			holder = token;
			try {
				return await owner.run(token, action);
			} finally {
				holder = null;
				release();
			}
		},
	};
}
