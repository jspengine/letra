/**
 * ITEM-140: the file adapter of the operational store, the default.
 *
 * Layout under the workspace data dir (unchanged from before the interface):
 *   workflow.json                      workflow, items, claims, handoffs, AC
 *   runtime/runs.json                  execution Runs and their leases
 *   operations/idempotency.json        idempotency records
 *   session-log/YYYY/MM/DD.jsonl       audit (plus the legacy session-log.json, read only)
 *   reports/security/*.json            snapshot documents
 *   backups/                           rotating copies of workflow.json
 *   runtime/workspace-transaction.*    writer lock and commit journal
 *
 * Every write is a temporary file renamed over the target; a change that
 * touches more than one file goes through the commit journal, so a reader
 * never sees one file of a change without the others.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RunEntity } from "@letra/types";
import type { Workflow } from "../../commands/flow-init.js";
import { getLetraDir } from "../../workspace/resolver.js";
import {
	type AuditEntry,
	BUSY_MESSAGE,
	CONFLICT_MESSAGE,
	type Decision,
	type IdempotencyRecord,
	type OperationalStore,
	type StateChange,
	type StateSnapshot,
	StorageError,
	stateRevision,
} from "../operational-store.js";
import {
	appendJsonlLine,
	jsonlPathForDate,
	readJsonlEntries,
	readLegacyEntries,
} from "./audit-files.js";
import { writeRotatingBackup } from "./workflow-backups.js";
import {
	readWorkflowFile,
	serializeWorkflow,
	sha256Text,
	workflowFilePath,
} from "./workflow-file.js";
import {
	commitWorkspaceTransaction,
	isWorkspaceTransactionCommitted,
	recoverUnderLock,
	recoverWorkspaceTransaction,
	type TransactionFileWrite,
	withWorkspaceTransactionLock,
	withWorkspaceTransactionLockSync,
	workspaceTransactionLockOwnerPid,
} from "./workspace-transaction.js";

const RUNS_SCHEMA_VERSION = 1;

function runsFilePath(root: string): string {
	return join(getLetraDir(root), "runtime", "runs.json");
}

function idempotencyFilePath(root: string): string {
	return join(getLetraDir(root), "operations", "idempotency.json");
}

function readText(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Parses runs.json; an absent file is an empty store, an unreadable one an INVALID_RUN_STORE error. */
function parseRuns(raw: string | null): RunEntity[] {
	if (raw === null) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("INVALID_RUN_STORE: execution run store is not valid JSON");
	}
	if (!parsed || typeof parsed !== "object")
		throw new Error("INVALID_RUN_STORE: expected an object");
	const value = parsed as { schemaVersion?: unknown; runs?: unknown };
	if (value.schemaVersion !== RUNS_SCHEMA_VERSION || !Array.isArray(value.runs)) {
		throw new Error("INVALID_RUN_STORE: unsupported schema or missing runs array");
	}
	return value.runs as RunEntity[];
}

function serializeRuns(runs: RunEntity[]): string {
	return `${JSON.stringify({ schemaVersion: RUNS_SCHEMA_VERSION, runs }, null, 2)}\n`;
}

function parseIdempotency(raw: string | null): Record<string, IdempotencyRecord> {
	if (raw === null) return {};
	try {
		return JSON.parse(raw) as Record<string, IdempotencyRecord>;
	} catch {
		throw new StorageError("CORRUPT", "IDEMPOTENCY_STORE_INVALID");
	}
}

/**
 * The lock of runs.json that writers of the Runs took before the interface
 * existed (an older CLI may still hold it). Taken inside the workspace lock;
 * a live holder refuses the change with RUN_STORE_BUSY, a dead one is cleared.
 */
function holdRunsLock(root: string): () => void {
	const path = `${runsFilePath(root)}.lock`;
	mkdirSync(dirname(path), { recursive: true });
	const open = () => {
		const fd = openSync(path, "wx", 0o600);
		writeFileSync(
			fd,
			JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
		);
		return fd;
	};
	let fd: number;
	try {
		fd = open();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		let stale = false;
		try {
			const lock = JSON.parse(readFileSync(path, "utf8")) as { pid?: number };
			if (Number.isInteger(lock.pid) && (lock.pid as number) > 0) {
				try {
					process.kill(lock.pid as number, 0);
				} catch (probeError) {
					stale = (probeError as NodeJS.ErrnoException).code === "ESRCH";
				}
			}
		} catch {
			/* a lock being written right now is live */
		}
		if (!stale)
			throw new StorageError(
				"BUSY",
				"RUN_STORE_BUSY: another process is updating execution runs",
				"other-process",
			);
		try {
			unlinkSync(path);
			fd = open();
		} catch {
			throw new StorageError(
				"BUSY",
				"RUN_STORE_BUSY: another process is updating execution runs",
				"other-process",
			);
		}
	}
	return () => {
		closeSync(fd);
		try {
			unlinkSync(path);
		} catch {
			/* keep the change's outcome */
		}
	};
}

/** A document key resolved under the data dir; keys that leave it are refused. */
function documentPath(root: string, key: string): string {
	const dataRoot = resolve(getLetraDir(root));
	if (typeof key !== "string" || !key || isAbsolute(key))
		throw new StorageError("CORRUPT", `INVALID_DOCUMENT_KEY:${key}`);
	const absolute = resolve(dataRoot, key);
	const rel = relative(dataRoot, absolute);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new StorageError("CORRUPT", `INVALID_DOCUMENT_KEY:${key}`);
	}
	return absolute;
}

/**
 * A snapshot read lazily: the workflow and the Runs are parsed on first
 * access. Outside a change the two parts are read at different instants (as
 * before the interface); inside `decide` the lock makes them one state.
 */
function lazySnapshot(root: string, readOnly = false): StateSnapshot {
	let workflow: Workflow | null | undefined;
	let runs: RunEntity[] | undefined;
	let revision: string | undefined;
	const snapshot = {
		get workflow() {
			if (workflow === undefined) {
				if (readOnly) {
					const text = readText(workflowFilePath(root));
					workflow = text === null ? null : (JSON.parse(text) as Workflow);
				} else workflow = readWorkflowFile(root);
			}
			return workflow ?? null;
		},
		set workflow(value: Workflow | null) {
			workflow = value;
			revision = undefined;
		},
		get runs() {
			if (runs === undefined) runs = parseRuns(readText(runsFilePath(root)));
			return runs;
		},
		set runs(value: RunEntity[]) {
			runs = value;
			revision = undefined;
		},
		get revision() {
			if (revision === undefined)
				revision = stateRevision({ workflow: snapshot.workflow, runs: snapshot.runs });
			return revision;
		},
	};
	return snapshot as StateSnapshot;
}

function asStorageError(root: string, error: unknown): unknown {
	if (
		error instanceof Error &&
		!(error instanceof StorageError) &&
		error.message.startsWith(BUSY_MESSAGE)
	) {
		const pid = workspaceTransactionLockOwnerPid(root);
		return new StorageError(
			"BUSY",
			error.message,
			pid !== null && pid !== process.pid ? "other-process" : "this-process",
		);
	}
	return error;
}

export function createFileStore(
	workspaceRoot: string,
	options: { readOnly?: boolean } = {},
): OperationalStore {
	const root = resolve(workspaceRoot);

	function writesFor<T>(decision: Decision<T>): TransactionFileWrite[] {
		const writes: TransactionFileWrite[] = [];
		const put = (path: string, contents: string) => {
			const current = readText(path);
			if (current === contents) return;
			writes.push({
				path,
				expectedHash: current === null ? null : sha256Text(current),
				contents,
			});
		};
		for (const [key, contents] of Object.entries(decision.documents ?? {}))
			put(documentPath(root, key), contents);
		if (decision.runs !== undefined) put(runsFilePath(root), serializeRuns(decision.runs));
		if (decision.remember) {
			const path = idempotencyFilePath(root);
			const records = parseIdempotency(readText(path));
			records[decision.remember.key] = decision.remember.record;
			put(path, `${JSON.stringify(records, null, 2)}\n`);
		}
		if (decision.workflow !== undefined) {
			const path = workflowFilePath(root);
			const current = readText(path);
			const contents = serializeWorkflow(decision.workflow);
			if (current !== contents) {
				// ITEM-88: every write of the workflow keeps a rotating copy of the previous one.
				if (current !== null) {
					try {
						writeRotatingBackup(root, current);
					} catch {
						/* best-effort backup */
					}
				}
				writes.push({
					path,
					expectedHash: current === null ? null : sha256Text(current),
					contents,
				});
			}
		}
		return writes;
	}

	function applyLocked<T>(change: StateChange<T>): T {
		const current = lazySnapshot(root);
		if (change.expectedRevision !== undefined && change.expectedRevision !== current.revision) {
			throw new StorageError("REVISION_CONFLICT", CONFLICT_MESSAGE);
		}
		const decision = change.decide(current);
		const transactionId = change.transactionId ?? randomUUID();
		const writes = writesFor(decision);
		const appends = (decision.audit ?? []).map((entry: AuditEntry) => {
			const line = JSON.stringify(entry);
			return {
				path: jsonlPathForDate(root, new Date(entry.timestamp)),
				dedupeToken: line,
				line,
			};
		});
		if (writes.length === 0 && appends.length === 0) return decision.result;
		const releaseRuns = decision.runs !== undefined ? holdRunsLock(root) : () => {};
		try {
			commitWorkspaceTransaction(root, {
				transactionId,
				writes,
				appends,
				validate: () => {},
			});
		} catch (error) {
			// The commit marker is the linearization point: once it is written the
			// change is durable, and recovery rolls the projections forward.
			if (!isWorkspaceTransactionCommitted(root, transactionId)) throw error;
			try {
				recoverUnderLock(root);
			} catch {
				/* the next reader recovers */
			}
			throw new StorageError(
				"COMMITTED",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			releaseRuns();
		}
		return decision.result;
	}

	return {
		read() {
			if (!options.readOnly) recoverWorkspaceTransaction(root);
			return lazySnapshot(root, options.readOnly);
		},
		apply<T>(change: StateChange<T>): T {
			if (options.readOnly) throw new Error("READ_ONLY_STORE");
			try {
				return withWorkspaceTransactionLockSync(root, () => applyLocked(change));
			} catch (error) {
				throw asStorageError(root, error);
			}
		},
		recall(key) {
			if (!options.readOnly) recoverWorkspaceTransaction(root);
			return parseIdempotency(readText(idempotencyFilePath(root)))[key] ?? null;
		},
		audit() {
			if (!options.readOnly) recoverWorkspaceTransaction(root);
			return [...readLegacyEntries(root), ...readJsonlEntries(root)];
		},
		appendAudit(entries) {
			if (options.readOnly) throw new Error("READ_ONLY_STORE");
			try {
				withWorkspaceTransactionLockSync(root, () => {
					for (const entry of entries)
						appendJsonlLine(
							jsonlPathForDate(root, new Date(entry.timestamp)),
							JSON.stringify(entry),
						);
				});
			} catch (error) {
				throw asStorageError(root, error);
			}
		},
		readDocument(key) {
			return readText(documentPath(root, key));
		},
		async exclusive<T>(action: () => Promise<T>): Promise<T> {
			if (options.readOnly) throw new Error("READ_ONLY_STORE");
			try {
				return await withWorkspaceTransactionLock(root, action);
			} catch (error) {
				throw asStorageError(root, error);
			}
		},
	};
}
