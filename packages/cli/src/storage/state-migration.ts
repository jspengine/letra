import { withWorkspaceTransactionLockSync } from "./files/workspace-transaction.js";
import { pathToFileURL } from "node:url";
import { normalizeLogEntry } from "./files/audit-files.js";
import { loadNodeSqlite } from "./sqlite/node-sqlite.js";
import { workflowContentHash, type WorkflowVersion } from "../workflow-versions/service.js";
import { createWriteGate, type WriteGate } from "../write-gate/index.js";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createFileStore } from "./files/file-store.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";
import type { IdempotencyRecord, OperationalStore } from "./operational-store.js";
import { getLetraDir } from "../workspace/resolver.js";
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, v]) => v !== undefined)
				.sort(([a], [b]) => a.localeCompare(b, "en"))
				.map(([k, v]) => [k, canonical(v)]),
		);
	return value;
}
function measure(value: unknown[]) {
	return {
		count: value.length,
		sha256: createHash("sha256")
			.update(JSON.stringify(canonical(value)))
			.digest("hex"),
	};
}
function files(root: string): string[] {
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.sort((a, b) => a.name.localeCompare(b.name, "en"))
		.flatMap((e) => (e.isDirectory() ? files(join(root, e.name)) : [join(root, e.name)]));
}
function validateAudit(root: string) {
	const legacy = join(root, "session-log.json");
	const entries: unknown[] = [];
	if (existsSync(legacy)) {
		const parsed = JSON.parse(readFileSync(legacy, "utf8"));
		if (!Array.isArray(parsed.entries)) throw new Error("AUDIT_INVALID: log legado inválido.");
		entries.push(...parsed.entries);
	}
	for (const path of files(join(root, "session-log"))) {
		if (!path.endsWith(".jsonl")) continue;
		for (const line of readFileSync(path, "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim()))
			entries.push(JSON.parse(line));
	}
	if (entries.some((entry) => !entry || typeof entry !== "object" || !normalizeLogEntry(entry)))
		throw new Error("AUDIT_INVALID: entrada de histórico inválida.");
}
function collect(
	root: string,
	store: OperationalStore,
	keys: { documents: string[]; idempotency: string[]; versions: string[] },
) {
	const state = store.read();
	return {
		items: measure(state.workflow?.items ?? []),
		runs: measure(state.runs),
		log: measure(store.audit()),
		idempotency: measure(keys.idempotency.map((key) => [key, store.recall(key)])),
		documents: measure(keys.documents.map((key) => [key, store.readDocument(key)])),
		workflowVersions: measure(
			keys.versions.map((key) => [key, readFileSync(join(root, key), "utf8")]),
		),
	};
}
/** Lê a origem sem recuperação ou normalizações que possam gravar arquivos. */
export function previewStateMigration(workspaceRoot: string) {
	const journal = readMigrationJournal(getLetraDir(workspaceRoot));
	if (journal)
		throw new Error(
			`MIGRATION_INTERRUPTED: a migração ${journal.id} parou na fase "${journal.phase}". Rode \`letra workspace migrate-state --apply\` para recuperar; a simulação não grava nada.`,
		);
	const previous = previousMigration(join(getLetraDir(workspaceRoot), "letra.db"));
	return previous ? { ...previous, alreadyMigrated: true } : simulate(workspaceRoot, ":memory:");
}
function simulate(workspaceRoot: string, databasePath: string) {
	const root = getLetraDir(workspaceRoot);
	validateAudit(root);
	const source = createFileStore(root, { readOnly: true });
	const snapshot = source.read();
	if (!snapshot.workflow) throw new Error("Workflow de origem ausente ou inválido.");
	const idempotencyPath = join(root, "operations/idempotency.json");
	const records: Record<string, IdempotencyRecord> = existsSync(idempotencyPath)
		? JSON.parse(readFileSync(idempotencyPath, "utf8"))
		: {};
	const keys = {
		documents: files(join(root, "reports/security")).map((p) =>
			relative(root, p).replaceAll("\\", "/"),
		),
		idempotency: Object.keys(records).sort(),
		versions: files(join(root, "workflow-definitions")).map((p) =>
			relative(root, p).replaceAll("\\", "/"),
		),
	};
	const destination = createSqliteStore(databasePath);
	try {
		destination.apply({
			decide: () => ({
				result: null,
				workflow: snapshot.workflow!,
				runs: snapshot.runs,
				audit: source.audit(),
				documents: Object.fromEntries(
					keys.documents.map((key) => [key, source.readDocument(key)!]),
				),
			}),
		});
		for (const key of keys.idempotency)
			destination.apply({
				decide: () => ({ result: null, remember: { key, record: records[key] } }),
			});
		const before = collect(root, source, keys);
		const after = collect(root, destination, keys);
		const entities = Object.fromEntries(
			Object.keys(before).map((key) => [
				key,
				{
					source: before[key as keyof typeof before],
					destination: after[key as keyof typeof after],
				},
			]),
		) as Record<
			keyof typeof before,
			{ source: ReturnType<typeof measure>; destination: ReturnType<typeof measure> }
		>;
		return {
			entities,
			stateRevision: { source: snapshot.revision, destination: destination.read().revision },
		};
	} finally {
		destination.close();
	}
}
const migrationKey = "migrations/state-0.15-to-0.16.json";
function checkSource(root: string) {
	validateAudit(root);
	const source = createFileStore(root, { readOnly: true });
	const snapshot = source.read();
	const now = Date.now();
	if (
		snapshot.workflow?.items.some(
			(item) =>
				item.claimedBy && (!item.claimExpiresAt || Date.parse(item.claimExpiresAt) > now),
		)
	)
		throw new Error("CLAIM_ACTIVE: há claim vigente.");
	if (snapshot.runs.some((run) => run.lease && Date.parse(run.lease.expiresAt) > now))
		throw new Error("LEASE_ACTIVE: há Run com lease ativo.");
	for (const path of files(join(root, "workflow-definitions"))) {
		if (!/[/\\]versions[/\\]v\d+\.json$/.test(path)) continue;
		const version = JSON.parse(readFileSync(path, "utf8")) as WorkflowVersion;
		if (version.contentHash !== workflowContentHash(version.content))
			throw new Error(`WORKFLOW_CONTENT_TAMPERED: ${path}`);
	}
	for (const name of [
		"runtime/workspace-transaction.lock",
		"runtime/workspace-transaction.json",
		"runtime/runs.json.lock",
	]) {
		if (existsSync(join(root, name))) throw new Error(`WORKSPACE_BUSY: ${name}`);
	}
}
function previousMigration(target: string) {
	if (!existsSync(target) || statSync(target).size === 0) return null;
	const { DatabaseSync } = loadNodeSqlite();
	if (["-wal", "-shm"].some((suffix) => existsSync(`${target}${suffix}`)))
		throw new Error("DATABASE_BUSY: há arquivos WAL/SHM; feche as conexões antes de migrar.");
	const db = new DatabaseSync(`${pathToFileURL(target).href}?immutable=1`, { readOnly: true });
	try {
		const tables = (
			db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
				)
				.all() as { name: string }[]
		).map((row) => row.name);
		const marker = tables.includes("documents")
			? (db.prepare("SELECT content FROM documents WHERE key = ?").get(migrationKey) as
					| { content: string }
					| undefined)
			: undefined;
		if (marker)
			return JSON.parse(marker.content) as ReturnType<typeof simulate> & { backup: string };
		for (const table of tables)
			if (
				(
					db
						.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`)
						.get() as { count: number }
				).count
			)
				throw new Error("DATABASE_HAS_STATE: letra.db contém estado.");
		return null;
	} finally {
		db.close();
	}
}
/** The 0.15 state files the migration moves to `legacy-0.15/`, in order. */
const LEGACY_STATE = [
	"workflow.json",
	"runtime/runs.json",
	"operations/idempotency.json",
	"session-log",
	"session-log.json",
] as const;
const JOURNAL = "migration-journal.json";

/**
 * Phases a migration goes through. The journal records the last one reached, so a
 * process that dies (no catch runs) leaves enough to finish or undo the migration.
 */
export type MigrationPhase =
	| "started"
	| "backup-verified"
	| "database-verified"
	| `moved:${(typeof LEGACY_STATE)[number]}`
	| "installed";

interface MigrationJournal {
	schemaVersion: 1;
	id: string;
	actor: string;
	/** Process running the migration: alive means it is still working, not interrupted. */
	pid: number;
	startedAt: string;
	phase: MigrationPhase;
	/** Relative to the data folder. */
	temporary: string;
	/** Relative to the data folder. */
	backup: string;
	/** sha256 of every file of the data folder before the migration, by relative path. */
	manifest: Record<string, string>;
}

export interface MigrationRecovery {
	id: string;
	phase: MigrationPhase;
	outcome: "completed" | "rolled-back";
}

/** Test seam: called after each phase is reached and journaled (fault injection). */
export interface StateMigrationOptions {
	onPhase?: (phase: MigrationPhase) => void;
}

function readMigrationJournal(root: string): MigrationJournal | null {
	const path = join(root, JOURNAL);
	if (!existsSync(path)) return null;
	try {
		const journal = JSON.parse(readFileSync(path, "utf8")) as MigrationJournal;
		if (journal.schemaVersion === 1 && journal.id && journal.manifest) return journal;
	} catch {
		// falls through to the refusal below
	}
	throw new Error(
		`MIGRATION_INTERRUPTED: ${JOURNAL} está ilegível. Não mexa em legacy-0.15/ nem em migration-backup-*/; restaure manualmente a partir do backup (confira manifest.sha256.json) e apague ${JOURNAL}.`,
	);
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * ITEM-154 (R1, P1): finishes or undoes a migration whose process died. Installed
 * (the letra.db carries this migration's marker): only the journal is left to clear.
 * Otherwise every moved file goes back, the temporary database and the partial backup
 * are removed, and the restored files must match the manifest taken before the start.
 * Anything else is refused with the exact manual procedure.
 */
function recoverInterruptedMigration(root: string, gate: WriteGate): MigrationRecovery | null {
	const journal = readMigrationJournal(root);
	if (!journal) return null;
	if (journal.pid !== process.pid && isAlive(journal.pid))
		throw new Error(
			`MIGRATION_IN_PROGRESS: o processo ${journal.pid} ainda está migrando (fase "${journal.phase}"). Espere ele terminar; se ele não for o letra, encerre-o e rode a migração de novo.`,
		);
	const manual = `Procedimento manual: os arquivos originais estão em ${journal.backup}/ (confira com manifest.sha256.json); copie-os de volta para a pasta de dados, apague legacy-0.15/, ${journal.temporary} e ${JOURNAL}, e rode a migração de novo.`;
	const target = join(root, "letra.db");
	// Taking the lock removes one left by a dead process (R1: the old WORKSPACE_BUSY).
	return withWorkspaceTransactionLockSync(root, (): MigrationRecovery => {
		if (journal.phase === "installed" || previousMigration(target)) {
			gate.remove(join(root, JOURNAL));
			return { id: journal.id, phase: journal.phase, outcome: "completed" };
		}
		const legacy = join(root, "legacy-0.15");
		const moved = LEGACY_STATE.filter((name) => existsSync(join(legacy, name)));
		// Checked before moving anything back, so a refusal leaves everything where it was.
		for (const name of moved)
			if (existsSync(join(root, name)))
				throw new Error(
					`MIGRATION_INTERRUPTED: ${name} existe na pasta de dados e em legacy-0.15/. ${manual}`,
				);
		for (const name of moved) gate.rename(join(legacy, name), join(root, name));
		if (files(legacy).length > 0)
			throw new Error(
				`MIGRATION_INTERRUPTED: legacy-0.15/ tem arquivos que a migração não moveu. ${manual}`,
			);
		gate.remove(legacy, { recursive: true });
		for (const suffix of ["", "-wal", "-shm"])
			gate.remove(join(root, journal.temporary + suffix));
		for (const [key, hash] of Object.entries(journal.manifest)) {
			const path = join(root, key);
			if (!existsSync(path) || sha256File(path) !== hash)
				throw new Error(
					`MIGRATION_INTERRUPTED: ${key} não confere com o manifesto tirado antes da migração. ${manual}`,
				);
		}
		gate.remove(join(root, journal.backup), { recursive: true });
		gate.remove(join(root, JOURNAL));
		return { id: journal.id, phase: journal.phase, outcome: "rolled-back" };
	});
}

/**
 * Finishes or undoes an interrupted migration and nothing else: null when there is none.
 * `applyStateMigration` runs it first, so calling it alone is only needed to inspect.
 */
export function recoverStateMigration(workspaceRoot: string): MigrationRecovery | null {
	const root = getLetraDir(workspaceRoot);
	return recoverInterruptedMigration(root, createWriteGate({ roots: [root] }));
}

/** O banco só se torna visível após a leitura de volta conferir com a origem. */
export function applyStateMigration(
	workspaceRoot: string,
	actor: string,
	options: StateMigrationOptions = {},
) {
	const root = getLetraDir(workspaceRoot);
	const gate = createWriteGate({ roots: [root] });
	const target = join(root, "letra.db");
	const recovery = recoverInterruptedMigration(root, gate);
	const previous = previousMigration(target);
	if (previous) return { ...previous, alreadyMigrated: true, ...(recovery ? { recovery } : {}) };
	checkSource(root);
	if (existsSync(join(root, "legacy-0.15")))
		throw new Error("LEGACY_EXISTS: pasta legacy-0.15 já existe.");
	const id = randomUUID();
	const temporaryName = `migration-${id}.db`;
	const backupName = `migration-backup-${id}`;
	const temporary = join(root, temporaryName);
	const backup = join(root, backupName);
	const originals = files(root);
	const manifest = Object.fromEntries(
		originals.map((path) => [relative(root, path).replaceAll("\\", "/"), sha256File(path)]),
	);
	const journal: MigrationJournal = {
		schemaVersion: 1,
		id,
		actor,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		phase: "started",
		temporary: temporaryName,
		backup: backupName,
		manifest,
	};
	const reach = (phase: MigrationPhase) => {
		journal.phase = phase;
		gate.replaceFile(join(root, JOURNAL), JSON.stringify(journal, null, 2));
		options.onPhase?.(phase);
	};
	const moved: string[] = [];
	let installed = false;
	reach("started");
	try {
		// O backup integral precede qualquer gravação no banco temporário.
		for (const path of originals) gate.copyFile(path, join(backup, relative(root, path)));
		for (const [key, hash] of Object.entries(manifest))
			if (
				createHash("sha256")
					.update(readFileSync(join(backup, key)))
					.digest("hex") !== hash
			)
				throw new Error("BACKUP_MISMATCH: cópia divergente.");
		gate.writeFile(join(backup, "manifest.sha256.json"), JSON.stringify(manifest, null, 2));
		reach("backup-verified");
		// The report is shared (printed, audited): the backup is named relative to the data folder.
		const report = { ...simulate(root, temporary), backup: backupName };
		if (
			Object.values(report.entities).some(
				(e) => JSON.stringify(e.source) !== JSON.stringify(e.destination),
			) ||
			report.stateRevision.source !== report.stateRevision.destination
		)
			throw new Error("MIGRATION_MISMATCH: conferência divergiu.");
		reach("database-verified");
		const result = withWorkspaceTransactionLockSync(root, () => {
			for (const [key, hash] of Object.entries(manifest))
				if (
					createHash("sha256")
						.update(readFileSync(join(root, key)))
						.digest("hex") !== hash
				)
					throw new Error("SOURCE_CHANGED: origem mudou durante a migração.");
			const store = createSqliteStore(temporary);
			try {
				store.apply({
					decide: () => ({
						result: null,
						documents: { [migrationKey]: JSON.stringify(report) },
						audit: [
							{
								id: `migration-${id}`,
								timestamp: new Date().toISOString(),
								action: "workspace_state_migrated",
								description: "Estado migrado da 0.15 para SQLite",
								itemId: null,
								acId: null,
								details: { actor, report, backup: backupName },
							},
						],
					}),
				});
			} finally {
				store.close();
			}
			for (const name of LEGACY_STATE) {
				if (!existsSync(join(root, name))) continue;
				gate.rename(join(root, name), join(root, "legacy-0.15", name));
				moved.push(name);
				reach(`moved:${name}`);
			}
			gate.rename(temporary, target);
			installed = true;
			reach("installed");
			return { ...report, alreadyMigrated: false, ...(recovery ? { recovery } : {}) };
		});
		gate.remove(join(root, JOURNAL));
		return result;
	} catch (error) {
		for (const name of moved.reverse())
			gate.rename(join(root, "legacy-0.15", name), join(root, name));
		if (moved.length) gate.remove(join(root, "legacy-0.15"), { recursive: true });
		gate.remove(backup, { recursive: true });
		if (!installed) gate.remove(join(root, JOURNAL));
		throw error;
	} finally {
		if (!installed) gate.remove(temporary);
		for (const suffix of ["-wal", "-shm"]) gate.remove(`${temporary}${suffix}`);
	}
}
