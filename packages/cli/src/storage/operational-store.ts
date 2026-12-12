/**
 * ITEM-140 (130.5): the interface of the operational state store.
 *
 * Operational state is what the domain operations read and change: the
 * workflow (items, stages, claims, handoffs, AC), the execution Runs (with
 * their leases), the audit trail, the idempotency records and the snapshot
 * documents an item references. Callers never see where it lives: they read a
 * snapshot with its revision and apply a change as one atomic decision.
 *
 * Every adapter (memory, files, and SQLite in 130.6) passes the same contract
 * suite: `storage/contract/store-contract.ts`. The design is recorded in
 * `docs/design/interface-de-armazenamento.md`.
 */
import { createHash } from "node:crypto";
import type { RunEntity } from "@letra/types";
import type { Workflow } from "../commands/flow-init.js";
import type { LogEntry } from "../session-log.js";

/** `sha256:<64 hex>` over the canonical JSON of the workflow and the Runs. */
export type StateRevision = string;

export interface OperationalState {
	workflow: Workflow | null;
	runs: RunEntity[];
}

export interface StateSnapshot extends OperationalState {
	revision: StateRevision;
}

/** One audit record. Same shape as the session log entry the CLI prints. */
export type AuditEntry = LogEntry;

/**
 * What an idempotency key resolves to: the fingerprint of the input that used
 * it first, plus whatever the caller recorded (the compact answer). The store
 * keeps the record as given and returns it as given.
 */
export interface IdempotencyRecord {
	fingerprint: string;
}

/**
 * What a change decides, computed inside the transaction from the state as
 * committed at that instant. Fields left `undefined` are not touched; a
 * decision with only `result` writes nothing (a consistent read, or a refusal).
 */
export interface Decision<T> {
	result: T;
	workflow?: Workflow;
	runs?: RunEntity[];
	/** Snapshot documents by key: a relative path with `/` separators (e.g. `reports/security/ITEM-1.json`). */
	documents?: Record<string, string>;
	/** Appended once per transaction id, even across a recovery replay. */
	audit?: AuditEntry[];
	/** Recorded together with the state, so a replay never sees one without the other. */
	remember?: { key: string; record: IdempotencyRecord };
}

export interface StateChange<T> {
	/**
	 * Optimistic check: when set, the change is refused with
	 * `StorageError("REVISION_CONFLICT")` unless the stored revision is still
	 * this one. Without it the change is serialized but not compared.
	 */
	expectedRevision?: StateRevision;
	/** Identifies the change for audit dedupe and crash recovery. Defaults to a fresh UUID. */
	transactionId?: string;
	/**
	 * Runs once, synchronously, with exclusive access, on the committed state.
	 * Throwing aborts the change and nothing is written. Must not await: the
	 * read and the write are one transaction (an SQLite `BEGIN IMMEDIATE`).
	 */
	decide: (current: StateSnapshot) => Decision<T>;
}

/**
 * - REVISION_CONFLICT: `expectedRevision` is no longer the stored revision.
 * - BUSY: another writer holds the lock (see `holder`).
 * - CORRUPT: stored data could not be read (e.g. an invalid idempotency store).
 * - COMMITTED: the change IS durable, but the adapter failed after its commit
 *   point (files: after the journal's commit marker). Readers see the change.
 *   SQLite never raises it: its COMMIT either happens or not.
 */
export type StorageErrorCode = "REVISION_CONFLICT" | "BUSY" | "CORRUPT" | "COMMITTED";

/**
 * Typed refusal of the store. The message keeps the prefixes the operations
 * already match on (`WORKSPACE_TRANSACTION_BUSY`, `WORKSPACE_TRANSACTION_CAS_CONFLICT`).
 */
export class StorageError extends Error {
	constructor(
		readonly code: StorageErrorCode,
		message: string,
		/** For BUSY: whether the writer lock is held by this process (an awaited change) or another one. */
		readonly holder?: "this-process" | "other-process",
	) {
		super(message);
		this.name = "StorageError";
	}
}

export const BUSY_MESSAGE = "WORKSPACE_TRANSACTION_BUSY";
export const CONFLICT_MESSAGE = "WORKSPACE_TRANSACTION_CAS_CONFLICT:state";

export interface OperationalStore {
	/** The committed state and its revision. Never a half-written state. */
	read(): StateSnapshot;
	/**
	 * Applies one change atomically: revision check, decision, state, documents,
	 * audit and idempotency record land together or not at all. Re-entrant
	 * inside `exclusive`. `decide` may read the store but must not apply.
	 */
	apply<T>(change: StateChange<T>): T;
	/** The idempotency record stored under `key`, or null. */
	recall(key: string): IdempotencyRecord | null;
	/** The whole audit trail, oldest first. */
	audit(): AuditEntry[];
	/** Appends audit records outside a state change (session events, reads). */
	appendAudit(entries: AuditEntry[]): void;
	/** A snapshot document by key, or null when absent. */
	readDocument(key: string): string | null;
	/**
	 * Holds the writer lock across an async action (validation, adapters).
	 * Other writers wait or get `StorageError("BUSY")`; `apply` and `read`
	 * inside the action re-enter.
	 */
	exclusive<T>(action: () => Promise<T>): Promise<T>;
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const entry = (value as Record<string, unknown>)[key];
			if (entry !== undefined) out[key] = canonical(entry);
		}
		return out;
	}
	return value;
}

/**
 * The storage revision: a hash of the canonical JSON (sorted keys, undefined
 * dropped) of the workflow and the Runs. It depends only on content, never on
 * formatting or on the adapter, so the same state has the same revision in
 * memory, in files and in SQLite.
 */
export function stateRevision(state: OperationalState): StateRevision {
	const body = JSON.stringify(canonical({ workflow: state.workflow, runs: state.runs }));
	return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}
