/**
 * ITEM-141: the SQLite adapter of the operational store, in
 * `~/.letra/workspaces/<ws>/letra.db` (`node:sqlite`, WAL).
 *
 * Writes
 *   `apply` is `BEGIN IMMEDIATE`, read, `decide`, write, `COMMIT`. The write
 *   lock is taken before the state is read, so two processes that read the same
 *   revision cannot both decide on it: the second one waits for the first to
 *   commit and then reads what the first wrote (or is refused by
 *   `expectedRevision`). There is no lock file, no journal and no PID check: if
 *   a process dies, SQLite rolls its transaction back and frees the lock.
 *
 * `exclusive`
 *   Holds a write transaction open across an async action. Inside it, `apply`
 *   re-enters as a SAVEPOINT on the held connection (a `decide` that throws
 *   rolls back only itself). The held transaction commits when the action ends,
 *   whether it resolved or threw: each inner `apply` counts as done, as it did
 *   with the file adapter. Reads of this process during the hold use the held
 *   connection, so they see what the hold already applied (other processes see
 *   it at the commit). Another writer of this process gets `BUSY` at once; one
 *   of another process waits up to the busy timeout and then gets `BUSY`.
 *
 * Nested calls
 *   The direction service reads through an `apply` that writes nothing, from
 *   inside the `decide` of an operation. A call made while this process has a
 *   `decide` running joins its transaction (a savepoint) instead of opening a
 *   second connection that would wait for the lock the first one holds.
 *
 * Connections
 *   One connection per call, closed after it (an open handle would keep
 *   `letra.db` and its `-wal`/`-shm` files locked on Windows). Only `exclusive`
 *   keeps one open, for as long as the hold lasts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RunEntity } from "@letra/types";
import type { Item, Workflow } from "../../commands/flow-init.js";
import {
	type AuditEntry,
	BUSY_MESSAGE,
	CONFLICT_MESSAGE,
	type Decision,
	type IdempotencyRecord,
	type OperationalState,
	type OperationalStore,
	type StateChange,
	type StateSnapshot,
	StorageError,
	stateRevision,
} from "../operational-store.js";
import { createWriteGate } from "../../write-gate/index.js";
import { loadNodeSqlite } from "./node-sqlite.js";
import { SCHEMA_SQL, SCHEMA_VERSION } from "./schema.js";

/** How long a writer waits for another process to finish its transaction. */
const BUSY_TIMEOUT_MS = 5_000;
/** The id of the one workflow a workspace has; versions are numbered under it. */
const WORKFLOW_ID = "main";

type Row = Record<string, unknown>;

interface Hold {
	token: symbol;
	db: DatabaseSync;
}

/** Per database path, for the whole process: who holds `exclusive`, and who waits for it. */
const holders = new Map<string, Hold>();
/** The connection of the `decide` running right now in this process, per path: a nested call joins it. */
const activeWrites = new Map<string, DatabaseSync>();
const queues = new Map<string, Promise<unknown>>();
const holdsOfContext = new AsyncLocalStorage<Map<string, Hold>>();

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

const canonicalJson = (value: unknown): string => JSON.stringify(canonical(value));
const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

function isBusy(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const { errcode, message } = error as { errcode?: unknown; message?: unknown };
	if (typeof errcode === "number" && (errcode & 0xff) === 5) return true;
	return (
		typeof message === "string" && /database is locked|database table is locked/i.test(message)
	);
}

function busyError(holder: "this-process" | "other-process"): StorageError {
	return new StorageError("BUSY", BUSY_MESSAGE, holder);
}

/**
 * ITEM-154 security (S3): SQLite opens the file it is given and follows a link at the
 * last component, so checking the folder is not enough. The database and its sidecars
 * must be regular files (or not exist yet) whose real destination is in the folder.
 */
function assertConfinedDatabase(path: string, folder: string): void {
	const gate = createWriteGate({ roots: [folder] });
	for (const file of ["", "-wal", "-shm", "-journal"].map((suffix) => path + suffix)) {
		let link = false;
		try {
			link = lstatSync(file).isSymbolicLink();
		} catch {
			// Missing: SQLite creates it in the folder checked below.
		}
		if (link)
			throw new Error(
				`DATABASE_LINK_REFUSED: ${basename(file)} é um link; o Letra só abre o banco como arquivo comum na pasta de dados.`,
			);
		gate.check(file);
	}
}

function openDatabase(path: string): DatabaseSync {
	const folder = resolve(dirname(path));
	if (path !== ":memory:") {
		createWriteGate({ roots: [folder] }).mkdir(folder);
		assertConfinedDatabase(path, folder);
	}
	const { DatabaseSync: Database } = loadNodeSqlite();
	const db = new Database(path);
	try {
		db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("PRAGMA synchronous = NORMAL");
		db.exec("PRAGMA foreign_keys = ON");
		ensureSchema(db);
	} catch (error) {
		db.close();
		if (isBusy(error)) throw busyError("other-process");
		throw error;
	}
	return db;
}

function ensureSchema(db: DatabaseSync): void {
	const found = (db.prepare("PRAGMA user_version").get() as { user_version: number })
		.user_version;
	if (found === SCHEMA_VERSION) return;
	if (found > SCHEMA_VERSION) {
		throw new StorageError(
			"CORRUPT",
			`LETRA_DB_SCHEMA_UNSUPPORTED: letra.db has schema ${found}, this CLI knows ${SCHEMA_VERSION}; update the CLI`,
		);
	}
	db.exec("BEGIN IMMEDIATE");
	try {
		// Another process may have created it between the check and the lock.
		const again = (db.prepare("PRAGMA user_version").get() as { user_version: number })
			.user_version;
		if (again === 0) {
			db.exec(SCHEMA_SQL);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* nothing open */
		}
		throw error;
	}
}

function parseJson<T>(text: unknown, what: string): T {
	try {
		return JSON.parse(String(text)) as T;
	} catch {
		throw new StorageError("CORRUPT", `LETRA_DB_INVALID_JSON: ${what}`);
	}
}

function metaValue(db: DatabaseSync, key: string): string | null {
	const row = db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(key) as
		| { value: string }
		| undefined;
	return row ? row.value : null;
}

function setMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare(
		"INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
	).run(key, value);
}

function loadWorkflow(db: DatabaseSync): Workflow | null {
	const head = db
		.prepare(
			"SELECT h.updated_at AS updated_at, v.content AS content FROM workflow_head h JOIN workflow_versions v ON v.id = h.version_id",
		)
		.get() as { updated_at: string | null; content: string } | undefined;
	if (!head) return null;
	const definition = parseJson<Record<string, unknown>>(head.content, "workflow definition");
	const items = (db.prepare("SELECT data FROM items ORDER BY position").all() as Row[]).map(
		(row) => parseJson<Item>(row.data, "item"),
	);
	const workflow: Record<string, unknown> = { ...definition, items };
	if (head.updated_at !== null) workflow.updatedAt = head.updated_at;
	return workflow as unknown as Workflow;
}

function loadRuns(db: DatabaseSync): RunEntity[] {
	return (db.prepare("SELECT data FROM runs ORDER BY position").all() as Row[]).map((row) =>
		parseJson<RunEntity>(row.data, "run"),
	);
}

function loadSnapshot(db: DatabaseSync): StateSnapshot {
	const workflow = loadWorkflow(db);
	const runs = loadRuns(db);
	const stored = metaValue(db, "state_revision");
	return { workflow, runs, revision: stored ?? stateRevision({ workflow, runs }) };
}

function storeWorkflowRows(db: DatabaseSync, workflow: Workflow): void {
	const { items, updatedAt, ...definition } = workflow as Workflow & Record<string, unknown>;
	const content = canonicalJson(definition);
	const contentHash = sha256Hex(content);
	const head = db
		.prepare(
			"SELECT h.version_id AS version_id, v.content_hash AS content_hash FROM workflow_head h JOIN workflow_versions v ON v.id = h.version_id",
		)
		.get() as { version_id: string; content_hash: string } | undefined;

	let versionId = head?.version_id;
	if (!head || head.content_hash !== contentHash) {
		const last = db
			.prepare(
				"SELECT COALESCE(MAX(number), 0) AS number FROM workflow_versions WHERE workflow_id = ?",
			)
			.get(WORKFLOW_ID) as { number: number };
		const number = last.number + 1;
		versionId = `${WORKFLOW_ID}@${number}`;
		db.prepare(
			"INSERT INTO workflow_versions (id, workflow_id, number, based_on_version_id, content_hash, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		).run(
			versionId,
			WORKFLOW_ID,
			number,
			head?.version_id ?? null,
			contentHash,
			content,
			new Date().toISOString(),
		);
	}
	db.prepare(
		"INSERT INTO workflow_head (id, version_id, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET version_id = excluded.version_id, updated_at = excluded.updated_at",
	).run(versionId as string, typeof updatedAt === "string" ? updatedAt : null);

	syncRows(
		db,
		"items",
		(items ?? []).map((item) => ({ id: item.id, data: canonicalJson(item) })),
	);
}

function storeRunRows(db: DatabaseSync, runs: RunEntity[]): void {
	syncRows(
		db,
		"runs",
		runs.map((run) => ({ id: run.id, data: canonicalJson(run) })),
	);
}

/** Makes the table hold exactly `rows`, in this order, touching only what changed. */
function syncRows(
	db: DatabaseSync,
	table: "items" | "runs",
	rows: { id: string; data: string }[],
): void {
	const existing = new Map<string, { position: number; data: string }>();
	for (const row of db.prepare(`SELECT id, position, data FROM ${table}`).all() as Row[])
		existing.set(String(row.id), { position: Number(row.position), data: String(row.data) });
	const wanted = new Set(rows.map((row) => row.id));
	const remove = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
	for (const id of existing.keys()) if (!wanted.has(id)) remove.run(id);
	const insert = db.prepare(`INSERT INTO ${table} (position, id, data) VALUES (?, ?, ?)`);
	const update = db.prepare(`UPDATE ${table} SET position = ?, data = ? WHERE id = ?`);
	rows.forEach((row, position) => {
		const before = existing.get(row.id);
		if (!before) insert.run(position, row.id, row.data);
		else if (before.position !== position || before.data !== row.data)
			update.run(position, row.data, row.id);
	});
}

function appendAuditRows(
	db: DatabaseSync,
	entries: AuditEntry[],
	transactionId: string | null,
): void {
	const insert = db.prepare("INSERT INTO audit_log (transaction_id, data) VALUES (?, ?)");
	for (const entry of entries) insert.run(transactionId, JSON.stringify(entry));
}

function rollback(db: DatabaseSync): void {
	try {
		db.exec("ROLLBACK");
	} catch {
		/* the transaction is already gone */
	}
}

export function createSqliteStore(databasePath: string): OperationalStore & { close(): void } {
	const path = databasePath === ":memory:" ? databasePath : resolve(databasePath);
	const memory = path === ":memory:" ? openDatabase(path) : undefined;

	const hold = (): Hold | undefined => holdsOfContext.getStore()?.get(path);

	/** The connection this process already has open for the database, if any (a hold, or a `decide` in progress). */
	const shared = (): DatabaseSync | undefined => activeWrites.get(path) ?? holders.get(path)?.db;

	/**
	 * Runs `action` on the connection of the hold when this process has one (its
	 * readers see what its own `exclusive` already applied, as with files), else on a
	 * short-lived connection.
	 */
	function withDatabase<T>(action: (db: DatabaseSync) => T): T {
		const open = shared() ?? memory;
		if (open) return action(open);
		const db = openDatabase(path);
		try {
			return action(db);
		} finally {
			db.close();
		}
	}

	/** A consistent read: every SELECT of `action` sees one committed state. */
	function read<T>(action: (db: DatabaseSync) => T): T {
		return withDatabase((db) => {
			if (shared()) return action(db);
			db.exec("BEGIN");
			try {
				return action(db);
			} finally {
				rollback(db);
			}
		});
	}

	function applyOn<T>(db: DatabaseSync, change: StateChange<T>): T {
		const current = loadSnapshot(db);
		if (change.expectedRevision !== undefined && change.expectedRevision !== current.revision) {
			throw new StorageError("REVISION_CONFLICT", CONFLICT_MESSAGE);
		}
		const outer = activeWrites.get(path);
		activeWrites.set(path, db);
		let decision: Decision<T>;
		try {
			decision = change.decide(current);
		} finally {
			if (outer) activeWrites.set(path, outer);
			else activeWrites.delete(path);
		}
		const transactionId = change.transactionId ?? randomUUID();

		const next: OperationalState = {
			workflow: decision.workflow !== undefined ? decision.workflow : current.workflow,
			runs: decision.runs !== undefined ? decision.runs : current.runs,
		};
		if (decision.workflow !== undefined) storeWorkflowRows(db, decision.workflow);
		if (decision.runs !== undefined) storeRunRows(db, decision.runs);
		if (decision.workflow !== undefined || decision.runs !== undefined)
			setMeta(db, "state_revision", stateRevision(next));
		for (const [key, contents] of Object.entries(decision.documents ?? {}))
			db.prepare(
				"INSERT INTO documents (key, content) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET content = excluded.content",
			).run(key, contents);
		if (decision.audit?.length) {
			const seen = db
				.prepare("SELECT 1 AS seen FROM audit_log WHERE transaction_id = ? LIMIT 1")
				.get(transactionId);
			if (!seen) appendAuditRows(db, decision.audit, transactionId);
		}
		if (decision.remember)
			db.prepare(
				"INSERT INTO idempotency (key, record) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET record = excluded.record",
			).run(decision.remember.key, JSON.stringify(decision.remember.record));
		return decision.result;
	}

	function writeTransaction<T>(db: DatabaseSync, body: () => T): T {
		try {
			db.exec("BEGIN IMMEDIATE");
		} catch (error) {
			if (isBusy(error)) throw busyError("other-process");
			throw error;
		}
		try {
			const result = body();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			rollback(db);
			throw error;
		}
	}

	return {
		close() {
			memory?.close();
		},
		read() {
			return read(loadSnapshot);
		},
		apply<T>(change: StateChange<T>): T {
			// Inside a `decide` of this process, or inside its `exclusive`: join the open
			// transaction as a savepoint, so a throw undoes only this change.
			const joined = activeWrites.get(path) ?? hold()?.db;
			if (joined) {
				joined.exec("SAVEPOINT apply");
				try {
					const result = applyOn(joined, change);
					joined.exec("RELEASE apply");
					return result;
				} catch (error) {
					joined.exec("ROLLBACK TO apply");
					joined.exec("RELEASE apply");
					throw error;
				}
			}
			if (holders.has(path)) throw busyError("this-process");
			const db = memory ?? openDatabase(path);
			try {
				return writeTransaction(db, () => applyOn(db, change));
			} finally {
				if (!memory) db.close();
			}
		},
		recall(key) {
			return read((db) => {
				const row = db.prepare("SELECT record FROM idempotency WHERE key = ?").get(key) as
					| { record: string }
					| undefined;
				return row ? parseJson<IdempotencyRecord>(row.record, "idempotency record") : null;
			});
		},
		audit() {
			return read((db) =>
				(db.prepare("SELECT data FROM audit_log ORDER BY seq").all() as Row[]).map((row) =>
					parseJson<AuditEntry>(row.data, "audit entry"),
				),
			);
		},
		appendAudit(entries) {
			if (entries.length === 0) return;
			// Inside a `decide` or an `exclusive` of this process the rows join the open transaction.
			const joined = activeWrites.get(path) ?? hold()?.db;
			if (joined) {
				appendAuditRows(joined, entries, null);
				return;
			}
			if (holders.has(path)) throw busyError("this-process");
			withDatabase((db) => writeTransaction(db, () => appendAuditRows(db, entries, null)));
		},
		readDocument(key) {
			return read((db) => {
				const row = db.prepare("SELECT content FROM documents WHERE key = ?").get(key) as
					| { content: string }
					| undefined;
				return row ? row.content : null;
			});
		},
		async exclusive<T>(action: () => Promise<T>): Promise<T> {
			if (hold()) return action();
			const previous = queues.get(path) ?? Promise.resolve();
			let release!: () => void;
			queues.set(
				path,
				new Promise<void>((resolveQueue) => {
					release = resolveQueue;
				}),
			);
			await previous;
			const token = Symbol("exclusive");
			let db: DatabaseSync | undefined;
			try {
				db = openDatabase(path);
				try {
					db.exec("BEGIN IMMEDIATE");
				} catch (error) {
					if (isBusy(error)) throw busyError("other-process");
					throw error;
				}
				const held: Hold = { token, db };
				holders.set(path, held);
				const holds = new Map(holdsOfContext.getStore() ?? []);
				holds.set(path, held);
				return await holdsOfContext.run(holds, action);
			} finally {
				holders.delete(path);
				if (db) {
					try {
						db.exec("COMMIT");
					} catch {
						rollback(db);
					}
					db.close();
				}
				release();
			}
		},
	};
}
