import { withWorkspaceTransactionLockSync } from "./files/workspace-transaction.js";
import { pathToFileURL } from "node:url";
import { normalizeLogEntry } from "./files/audit-files.js";
import { loadNodeSqlite } from "./sqlite/node-sqlite.js";
import { workflowContentHash, type WorkflowVersion } from "../workflow-versions/service.js";
import { createWriteGate } from "../write-gate/index.js";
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
/** O banco só se torna visível após a leitura de volta conferir com a origem. */
export function applyStateMigration(workspaceRoot: string, actor: string) {
	const root = getLetraDir(workspaceRoot);
	const gate = createWriteGate({ roots: [root] });
	const target = join(root, "letra.db");
	const previous = previousMigration(target);
	if (previous) return { ...previous, alreadyMigrated: true };
	checkSource(root);
	if (existsSync(join(root, "legacy-0.15")))
		throw new Error("LEGACY_EXISTS: pasta legacy-0.15 já existe.");
	const id = randomUUID();
	const temporary = join(root, `migration-${id}.db`);
	const backup = join(root, `migration-backup-${id}`);
	const originals = files(root);
	const manifest = Object.fromEntries(
		originals.map((path) => [
			relative(root, path).replaceAll("\\", "/"),
			createHash("sha256").update(readFileSync(path)).digest("hex"),
		]),
	);
	const moved: string[] = [];
	let installed = false;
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
		const report = { ...simulate(root, temporary), backup };
		if (
			Object.values(report.entities).some(
				(e) => JSON.stringify(e.source) !== JSON.stringify(e.destination),
			) ||
			report.stateRevision.source !== report.stateRevision.destination
		)
			throw new Error("MIGRATION_MISMATCH: conferência divergiu.");
		return withWorkspaceTransactionLockSync(root, () => {
			for (const [key, hash] of Object.entries(manifest))
				if (
					createHash("sha256")
						.update(readFileSync(join(root, key)))
						.digest("hex") !== hash
				)
					throw new Error("SOURCE_CHANGED: origem mudou durante a migração.");
			const store = createSqliteStore(temporary);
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
							details: { actor, report, backup },
						},
					],
				}),
			});
			for (const name of [
				"workflow.json",
				"runtime/runs.json",
				"operations/idempotency.json",
				"session-log",
				"session-log.json",
			]) {
				if (!existsSync(join(root, name))) continue;
				gate.rename(join(root, name), join(root, "legacy-0.15", name));
				moved.push(name);
			}
			gate.rename(temporary, target);
			installed = true;
			return { ...report, alreadyMigrated: false };
		});
	} catch (error) {
		for (const name of moved.reverse())
			gate.rename(join(root, "legacy-0.15", name), join(root, name));
		if (moved.length) gate.remove(join(root, "legacy-0.15"), { recursive: true });
		gate.remove(backup, { recursive: true });
		throw error;
	} finally {
		if (!installed) gate.remove(temporary);
		for (const suffix of ["-wal", "-shm"]) gate.remove(`${temporary}${suffix}`);
	}
}
