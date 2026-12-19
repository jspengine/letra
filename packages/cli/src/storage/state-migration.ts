import {
	recoverWorkspaceTransaction,
	workspaceTransactionLockOwnerPid,
	withWorkspaceTransactionLockSync,
	type WorkspaceLockOptions,
} from "./files/workspace-transaction.js";
import { pathToFileURL } from "node:url";
import { normalizeLogEntry } from "./files/audit-files.js";
import { loadNodeSqlite } from "./sqlite/node-sqlite.js";
import { workflowContentHash, type WorkflowVersion } from "../workflow-versions/service.js";
import {
	createWriteGate,
	type WriteGate,
	WriteOutsideWorkspaceError,
} from "../write-gate/index.js";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { createFileStore } from "./files/file-store.js";
import { lockOwnerPid } from "./files/workspace-transaction.js";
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
	const root = getLetraDir(workspaceRoot);
	const previous = previousMigration(join(root, "letra.db"));
	if (previous) refuseLegacyStateAtRoot(root);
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
			throw new Error(
				`WORKFLOW_CONTENT_TAMPERED: ${relative(root, path).replaceAll("\\", "/")}`,
			);
	}
	if (existsSync(join(root, WORKSPACE_LOCK))) throw new Error(lockBusy(root));
	for (const name of [OPERATION_JOURNAL, "runtime/runs.json.lock"]) {
		if (existsSync(join(root, name))) throw new Error(`WORKSPACE_BUSY: ${name}`);
	}
}

const WORKSPACE_LOCK = "runtime/workspace-transaction.lock";
/** Journal of an operation of the workspace (board, agents): never created by the migration. */
const OPERATION_JOURNAL = "runtime/workspace-transaction.json";

/** ITEM-154 R4 (AC9): the refusal for a lock the migration did not take, with what to do. */
function lockBusy(root: string): string {
	const owner = workspaceTransactionLockOwnerPid(root);
	if (owner === null)
		return `WORKSPACE_BUSY: ${WORKSPACE_LOCK}: a trava do workspace não informa o processo dono (está sendo criada agora ou ficou ilegível). Nada foi alterado. Rode de novo em instantes; se a resposta se repetir, não apague a trava: copie a pasta de dados inteira para fora dela e peça ajuda a quem conhece o Letra.`;
	return `WORKSPACE_BUSY: ${WORKSPACE_LOCK}: a trava do workspace pertence ao processo ${owner}, que está ativo. Pode ser o board, um agente ou outra sessão do Letra gravando agora, ou outro programa que recebeu o mesmo número depois de uma queda; o Letra não distingue os dois e não alterou nada. Não apague a trava nem encerre esse processo. Feche board, agentes e outras sessões e rode de novo. Se você confirmou que o processo ${owner} não é do Letra (a máquina foi reiniciada, ou ele é de outro programa), rode \`letra workspace migrate-state --apply --interrupted-pid ${owner}\`: a trava é copiada para ${WORKSPACE_LOCK}.stale-${owner}-<horário> antes de ser retirada.`;
}
function previousMigration(target: string) {
	// ITEM-154 R4 (AC10): sidecars are looked at before an absent or empty letra.db is
	// taken for "never installed": they may hold pages of the database.
	const sidecars = ["-wal", "-shm", "-journal"]
		.filter((suffix) => existsSync(`${target}${suffix}`))
		.map((suffix) => `${basename(target)}${suffix}`);
	if (!existsSync(target) || statSync(target).size === 0) {
		if (sidecars.length)
			throw new Error(
				`DATABASE_INCONCLUSIVE: o ${basename(target)} está ${existsSync(target) ? "vazio" : "ausente"}, mas ${sidecars.join(", ")} existe; esses arquivos podem guardar dados do banco, e o Letra não conclui se a migração foi instalada. Nada foi alterado.`,
			);
		return null;
	}
	const { DatabaseSync } = loadNodeSqlite();
	if (sidecars.length)
		throw new Error(
			`DATABASE_BUSY: há ${sidecars.join(", ")}; feche as conexões antes de migrar.`,
		);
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
const LEGACY = "legacy-0.15";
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
	/** Process running the migration: alive means it may still be working. */
	pid: number;
	startedAt: string;
	phase: MigrationPhase;
	/** Relative to the data folder. */
	temporary: string;
	/** Relative to the data folder. */
	backup: string;
	/** sha256 of every file of the data folder before the migration, by relative path. */
	manifest: Record<string, string>;
	/**
	 * ITEM-154 R8 (AC16): true once this migration created the private folder and the
	 * empty database in it. Only then are they its own to remove; a journal without it
	 * (an occupied name, or a stop before the reservation) leaves them as they are.
	 */
	temporaryReserved?: true;
}

export interface MigrationRecovery {
	id: string;
	phase: MigrationPhase;
	outcome: "completed" | "rolled-back";
	/** The lock left by the dead migration, copied before it was retired (relative path). */
	staleLock?: string;
}

export interface StateMigrationOptions {
	/** Test seam: called after each phase is reached and journaled (fault injection). */
	onPhase?: (phase: MigrationPhase) => void;
	/**
	 * PID a human confirmed is not this migration (reused by another program after
	 * the crash). Only that exact PID is ignored; any other live PID still refuses.
	 */
	interruptedPid?: number;
}

function stateNameOf(key: string): (typeof LEGACY_STATE)[number] | undefined {
	return LEGACY_STATE.find((name) => key === name || key.startsWith(`${name}/`));
}

/**
 * ITEM-154 R2 (AC5): the manual procedure, by what is known of the interruption.
 * Every path starts by stopping the writers and keeping a copy of the interrupted
 * state, and nothing is removed before the restored files match the manifest.
 */
function manualProcedure(root: string, journal: MigrationJournal | null): string {
	const steps = [
		"Pare tudo que grava no workspace: board, agentes e outras sessões do letra.",
		"Copie a pasta de dados inteira para fora dela, do jeito que está: é o estado interrompido, e nada deve ser apagado antes dessa cópia.",
	];
	if (!journal) {
		// ITEM-154 R3 (AC7): without the journal, the marker in letra.db tells an installed
		// migration (finish it) from one that was not (undo it); anything else escalates.
		const install = installEvidence(root);
		if (install.kind === "unknown") {
			steps.push(
				`Não dá para saber pelo letra.db se a migração foi instalada (${install.reason}). Então não apague, não copie e não mova nada: peça ajuda a quem conhece o Letra, levando a cópia do passo 2.`,
			);
			return numbered(steps);
		}
		if (install.kind === "installed")
			steps.push(
				"O letra.db tem a marca da migração: ela foi instalada, e o letra.db é o estado vigente. Não copie o backup de volta nem devolva arquivos de legacy-0.15/ para a pasta de dados: ficariam dois estados graváveis.",
				`Confira que nenhum destes está na pasta de dados fora de legacy-0.15/: ${LEGACY_STATE.join(", ")}. Se algum estiver, não apague nada e peça ajuda a quem conhece o Letra.`,
				`Apague só ${JOURNAL}. Mantenha letra.db, legacy-0.15/ e ${install.backup}/, e guarde a cópia do passo 2 até a próxima execução responder "já migrado".`,
			);
		else
			steps.push(
				"O letra.db não tem a marca da migração: ela não foi instalada, e o estado vigente são os arquivos 0.15, na pasta de dados ou em legacy-0.15/.",
				"Só serve uma pasta migration-backup-*/ que tenha manifest.sha256.json, gravado depois de a cópia inteira conferir, e cujos arquivos confiram todos com os hashes desse manifesto. Se nenhuma pasta passar nessa conferência, ou se houver na pasta de dados um letra.db que não esteja nesse manifesto, não apague nada e peça ajuda a quem conhece o Letra: os originais estão na pasta de dados ou em legacy-0.15/.",
				"Com um backup conferido, copie os arquivos dele de volta para a pasta de dados, confira os hashes restaurados com o manifesto e só então apague legacy-0.15/, a pasta do banco temporário migration-<id>/ (ou, numa migração da 0.16.0, o banco migration-<id>.db com seus -wal/-shm; nunca o letra.db), o backup e migration-journal.json. Guarde a cópia do passo 2 até a migração terminar.",
			);
	} else if (!existsSync(join(root, LEGACY)))
		steps.push(
			`Nenhum arquivo de estado saiu da raiz: os arquivos dela são o estado vigente, inclusive o que tiver sido gravado durante a migração. Não copie ${journal.backup}/ por cima deles${journal.phase === "started" ? "; nessa fase ele nem estava completo" : ""}.`,
			`Confira a raiz com o manifesto que está em ${JOURNAL}. Se só mudou o que os escritores gravaram, apague apenas ${journal.temporary}, ${journal.backup}/ e ${JOURNAL}. Se não souber explicar a diferença, não apague nada e peça ajuda.`,
		);
	else
		steps.push(
			`O backup ${journal.backup}/ foi conferido antes de mover os arquivos. Confira cada arquivo dele com ${journal.backup}/manifest.sha256.json; se algum não conferir, não apague nada e peça ajuda a quem conhece o Letra.`,
			`Copie os arquivos do backup de volta para a pasta de dados, confira os hashes restaurados com o manifesto e só então apague legacy-0.15/, ${journal.temporary}, ${journal.backup}/ e ${JOURNAL}.`,
		);
	// ITEM-154 R4 (AC9): the lock a killed migration leaves is part of the procedure.
	steps.push(
		`Não apague ${WORKSPACE_LOCK}, se existir: a próxima execução guarda uma cópia dela e a retira sozinha quando o processo dono já terminou. Se a resposta for WORKSPACE_BUSY, siga o que ela diz.`,
		"Rode `letra workspace migrate-state --apply` de novo.",
	);
	return numbered(steps);
}

function numbered(steps: string[]): string {
	return `Procedimento manual: ${steps.map((step, index) => `(${index + 1}) ${step}`).join(" ")}`;
}

/** What letra.db says of the install: its marker, none, or nothing reliable. */
function installEvidence(
	root: string,
):
	| { kind: "installed"; backup: string }
	| { kind: "not-installed" }
	| { kind: "unknown"; reason: string } {
	try {
		const previous = previousMigration(join(root, "letra.db"));
		return previous
			? { kind: "installed", backup: previous.backup }
			: { kind: "not-installed" };
	} catch (error) {
		return { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * ITEM-154 R3 (AC7): a marked letra.db with 0.15 state files at the root would be two
 * writable states. Refused, changing nothing, instead of answering already migrated.
 */
function refuseLegacyStateAtRoot(root: string): void {
	const found = LEGACY_STATE.filter((name) => existsSync(join(root, name)));
	if (!found.length) return;
	throw new Error(
		`LEGACY_STATE_AT_ROOT: o letra.db tem a marca da migração, mas ${found.join(", ")} também está na pasta de dados, fora de legacy-0.15/. Seriam dois estados graváveis. Nada foi alterado. Pare tudo que grava no workspace, copie a pasta de dados inteira para fora dela e peça ajuda a quem conhece o Letra antes de apagar ou mover qualquer arquivo.`,
	);
}

/**
 * Paths the migration and its own workspace lock create in the data folder: not source.
 * ITEM-154 R4 (AC8): the operation journal is not one of them. A writer that died after
 * committing leaves it with an operation not yet projected on the files, so it is a
 * change of the source like any other.
 */
/**
 * ITEM-154 R7 (AC14): the private folder holding the temporary database, null for a
 * journal written by 0.16.0, whose temporary database sits at the root.
 */
function temporaryFolder(journal: { temporary: string }): string | null {
	const slash = journal.temporary.indexOf("/");
	return slash === -1 ? null : journal.temporary.slice(0, slash);
}

function isMigrationArtifact(key: string, journal: MigrationJournal): boolean {
	const folder = temporaryFolder(journal);
	return (
		key === JOURNAL ||
		key.startsWith(`${journal.backup}/`) ||
		(folder !== null && key.startsWith(`${folder}/`)) ||
		["", "-wal", "-shm", "-journal"].some((suffix) => key === journal.temporary + suffix) ||
		key === WORKSPACE_LOCK
	);
}

/**
 * ITEM-154 R7 (AC15): a refusal or a failure is printed, copied into issues and logs:
 * it names files relative to the data folder. Any absolute path a filesystem error
 * carries (the data folder, the workspace, the home folder), in every spelling, is
 * replaced by a neutral name; what is after it, the relative part, stays.
 */
export function redactMachinePaths(message: string, workspaceRoot: string): string {
	const names: Array<[string, string]> = [];
	try {
		names.push([getLetraDir(workspaceRoot), "<pasta de dados>"]);
	} catch {
		// No workspace for this folder: the refusal that said so is still redacted below.
	}
	names.push([workspaceRoot, "<workspace>"], [homedir(), "~"]);
	let redacted = message;
	for (const [path, name] of names) {
		if (!path || path === "/") continue;
		const spellings = [
			path,
			path.replaceAll("\\", "/"),
			JSON.stringify(path).slice(1, -1),
		].sort((a, b) => b.length - a.length);
		for (const spelling of new Set(spellings)) redacted = redacted.split(spelling).join(name);
	}
	return redacted;
}

/**
 * The temporary database, its sidecars and, when empty, its private folder.
 *
 * ITEM-154 R8 (AC16): only what this migration created. The private folder is removed
 * only when the journal records the reservation; otherwise whatever is at that name,
 * a folder, a database, sidecars or a link, was there before and stays untouched.
 * A 0.16.0 journal names a database at the root, which that version always created.
 */
function removeTemporary(
	root: string,
	gate: WriteGate,
	journal: { temporary: string; temporaryReserved?: true },
): void {
	const folder = temporaryFolder(journal);
	const folderPath = folder ? join(root, folder) : null;
	if (folderPath && journal.temporaryReserved !== true) return;
	// Reserved, then replaced by a link: the link itself goes, never what it points to.
	if (folderPath && lstatSync(folderPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
		gate.remove(folderPath);
		return;
	}
	for (const suffix of ["", "-wal", "-shm", "-journal"])
		gate.remove(join(root, journal.temporary + suffix));
	if (folderPath && existsSync(folderPath)) gate.removeEmptyDir(folderPath);
}

/**
 * ITEM-154 R3 (AC6): every difference between the data folder and the manifest: files
 * changed, removed, and new ones (a session-log/*.jsonl a writer created). Checking
 * the hashes of the manifest alone would install a letra.db without the new files.
 */
function sourceChanges(root: string, journal: MigrationJournal): string[] {
	const now = new Set(
		files(root)
			.map((path) => relative(root, path).replaceAll("\\", "/"))
			.filter((key) => !isMigrationArtifact(key, journal)),
	);
	const changes: string[] = [];
	for (const [key, hash] of Object.entries(journal.manifest))
		if (!now.has(key)) changes.push(`removido: ${key}`);
		else if (sha256File(join(root, key)) !== hash) changes.push(`alterado: ${key}`);
	for (const key of now) if (!(key in journal.manifest)) changes.push(`novo: ${key}`);
	return changes;
}

const PHASES: readonly string[] = [
	"started",
	"backup-verified",
	"database-verified",
	...LEGACY_STATE.map((name) => `moved:${name}`),
	"installed",
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * ITEM-154 security (S1): a key of the manifest names a file of the data folder: a
 * relative path with forward slashes, no `.`/`..` or empty segment, no drive or root,
 * and never a migration artifact (journal, temporary, backup, legacy-0.15/).
 */
function manifestKeyProblem(
	key: string,
	journal: { temporary: string; backup: string },
): string | null {
	const segments = key.split("/");
	if (
		!key ||
		key.includes("\\") ||
		key.includes("\0") ||
		/^[a-zA-Z]:/.test(key) ||
		segments.some((part) => part === "" || part === "." || part === "..")
	)
		return `o manifesto tem um caminho inválido: ${JSON.stringify(key)}`;
	if (
		key === JOURNAL ||
		segments[0] === LEGACY ||
		segments[0] === journal.backup ||
		segments[0] === temporaryFolder(journal) ||
		["", "-wal", "-shm", "-journal"].some((suffix) => key === journal.temporary + suffix)
	)
		return `o manifesto lista um artefato da migração: ${key}`;
	return null;
}

/**
 * ITEM-154 security (S1): every field the recovery acts on, checked before anything
 * is read, copied, moved or removed. The temporary and the backup it removes are the
 * names this migration's id gives them, so a journal cannot point the cleanup at an
 * original. Null when the journal is coherent; otherwise why it is not.
 */
function journalProblem(value: unknown): string | null {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return "não é um objeto";
	const journal = value as Record<string, unknown>;
	if (journal.schemaVersion !== 1) return "schemaVersion não é 1";
	if (typeof journal.id !== "string" || !UUID.test(journal.id)) return "id não é um UUID";
	// A journal written by 0.16.0 names a temporary database at the root.
	if (
		journal.temporary !== `migration-${journal.id}/letra.db` &&
		journal.temporary !== `migration-${journal.id}.db`
	)
		return "temporary não é o banco temporário desta migração";
	if (journal.backup !== `migration-backup-${journal.id}`)
		return "backup não é a pasta de backup desta migração";
	if (typeof journal.pid !== "number" || !Number.isSafeInteger(journal.pid) || journal.pid <= 0)
		return "pid não é um número de processo";
	if (typeof journal.phase !== "string" || !PHASES.includes(journal.phase))
		return "fase desconhecida";
	if (typeof journal.actor !== "string" || typeof journal.startedAt !== "string")
		return "actor ou startedAt ausente";
	if (journal.temporaryReserved !== undefined && journal.temporaryReserved !== true)
		return "temporaryReserved não é true";
	const manifest = journal.manifest;
	if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest))
		return "manifesto ausente";
	for (const [key, hash] of Object.entries(manifest)) {
		const problem = manifestKeyProblem(key, {
			temporary: journal.temporary,
			backup: journal.backup,
		});
		if (problem) return problem;
		if (typeof hash !== "string" || !SHA256.test(hash))
			return `o manifesto tem um hash inválido para ${key}`;
	}
	return null;
}

function readMigrationJournal(root: string): MigrationJournal | null {
	const path = join(root, JOURNAL);
	if (!existsSync(path)) return null;
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error(
			`MIGRATION_INTERRUPTED: ${JOURNAL} está ilegível, e nada foi alterado. ${manualProcedure(root, null)}`,
		);
	}
	const problem = journalProblem(value);
	if (problem)
		throw new Error(
			`MIGRATION_INTERRUPTED: ${JOURNAL} é legível mas não é coerente (${problem}); o Letra não age sobre ele, e nada foi alterado. ${manualProcedure(root, null)}`,
		);
	return value as MigrationJournal;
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

/** Where a file of the manifest is now: in legacy-0.15/ when its state file was moved. */
function currentLocation(root: string, key: string): string {
	const name = stateNameOf(key);
	return name && existsSync(join(root, LEGACY, name)) ? join(root, LEGACY, key) : join(root, key);
}

/**
 * ITEM-154 R2 (AC4): every reason not to roll back, found before anything is moved
 * or removed. Null when the originals, wherever they are now, match the manifest.
 */
function rollbackRefusal(root: string, journal: MigrationJournal): string | null {
	const legacy = join(root, LEGACY);
	for (const name of LEGACY_STATE)
		if (existsSync(join(legacy, name)) && existsSync(join(root, name)))
			return `${name} existe na pasta de dados e em legacy-0.15/.`;
	const foreign = files(legacy)
		.map((path) => relative(legacy, path).replaceAll("\\", "/"))
		.filter((key) => !stateNameOf(key));
	if (foreign.length)
		return `legacy-0.15/ tem arquivos que a migração não moveu: ${foreign.join(", ")}.`;
	for (const [key, hash] of Object.entries(journal.manifest)) {
		const path = currentLocation(root, key);
		if (!existsSync(path) || sha256File(path) !== hash)
			return `${key} não confere com o manifesto tirado antes da migração.`;
	}
	return null;
}

/**
 * ITEM-154 R2 (AC3): undoes a migration that was not installed, for an exception in
 * this process and for a process that died alike. The originals are checked against
 * the manifest before anything moves and again where they end up; the backup and the
 * journal are the last things removed, so any failure leaves them for a new attempt.
 * The caller holds the workspace lock.
 */
function rollBack(root: string, gate: WriteGate, journal: MigrationJournal): void {
	const refusal = rollbackRefusal(root, journal);
	if (refusal)
		throw new Error(
			`MIGRATION_INTERRUPTED: ${refusal} Nada foi alterado. ${manualProcedure(root, journal)}`,
		);
	try {
		const legacy = join(root, LEGACY);
		for (const name of LEGACY_STATE)
			if (existsSync(join(legacy, name))) gate.rename(join(legacy, name), join(root, name));
		gate.remove(legacy, { recursive: true });
		removeTemporary(root, gate, journal);
		const restored = rollbackRefusal(root, journal);
		if (restored) throw new Error(restored);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`ROLLBACK_INCOMPLETE: ${reason} ${journal.backup}/ e ${JOURNAL} foram mantidos; rode \`letra workspace migrate-state --apply\` de novo para continuar. ${manualProcedure(root, journal)}`,
			{ cause: error },
		);
	}
	try {
		gate.remove(join(root, journal.backup), { recursive: true });
		gate.remove(join(root, JOURNAL));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const left = [journal.backup, JOURNAL]
			.filter((name) => existsSync(join(root, name)))
			.map((name) => (name === JOURNAL ? name : `${name}/`));
		throw new Error(
			`ROLLBACK_CLEANUP_PENDING: os originais voltaram para a pasta de dados e conferem com o manifesto, mas falta apagar ${left.join(" e ")} (${reason}). Rode \`letra workspace migrate-state --apply\` de novo para terminar a limpeza.`,
			{ cause: error },
		);
	}
}

/**
 * ITEM-154 (R1, P1): finishes or undoes a migration whose process died. Installed
 * (the letra.db carries this migration's marker): only the journal is left to clear,
 * and legacy-0.15/ and the backup stay. Otherwise it rolls back (see `rollBack`).
 */
function recoverInterruptedMigration(
	root: string,
	gate: WriteGate,
	options: StateMigrationOptions,
): MigrationRecovery | null {
	const journal = readMigrationJournal(root);
	if (!journal) return null;
	if (
		journal.pid !== process.pid &&
		journal.pid !== options.interruptedPid &&
		isAlive(journal.pid)
	)
		throw new Error(
			`MIGRATION_IN_PROGRESS: o diário da migração ${journal.id} (iniciada em ${journal.startedAt}, fase "${journal.phase}") aponta o processo ${journal.pid}, que está ativo. Pode ser a migração ainda em andamento ou outro programa que recebeu o mesmo número depois de uma queda; o Letra não distingue os dois e não alterou nada. Não encerre esse processo. Se ele for a migração, espere terminar. Se você confirmou que não é (a máquina foi reiniciada, ou o processo é de outro programa), rode \`letra workspace migrate-state --apply --interrupted-pid ${journal.pid}\`.`,
		);
	const target = join(root, "letra.db");
	// ITEM-154 R5 (AC11, AC12): the lock the dead migration left is copied and retired
	// here, before the lock is taken. Taking it would remove a dead owner's lock with no
	// copy, and would refuse the PID a human confirmed with --interrupted-pid.
	const staleLock = retireStaleLock(root, gate, options);
	const report = (outcome: MigrationRecovery["outcome"]): MigrationRecovery => ({
		id: journal.id,
		phase: journal.phase,
		outcome,
		...(staleLock ? { staleLock } : {}),
	});
	try {
		return withLock(root, (): MigrationRecovery => {
			if (journal.phase === "installed" || previousMigration(target)) {
				refuseLegacyStateAtRoot(root);
				removeTemporary(root, gate, journal);
				gate.remove(join(root, JOURNAL));
				return report("completed");
			}
			rollBack(root, gate, journal);
			return report("rolled-back");
		});
	} catch (error) {
		// A refusal changes nothing: the lock goes back where it was, byte for byte,
		// unless another writer has taken the lock meanwhile (then the copy stays).
		if (staleLock) restoreLock(root, gate, staleLock);
		throw error;
	}
}

/** The workspace lock, with WORKSPACE_BUSY naming its owner when it cannot be taken. */
function withLock<T>(root: string, action: () => T, options: WorkspaceLockOptions = {}): T {
	try {
		return withWorkspaceTransactionLockSync(root, action, options);
	} catch (error) {
		if (error instanceof Error && error.message === "WORKSPACE_TRANSACTION_BUSY")
			throw new Error(lockBusy(root), { cause: error });
		throw error;
	}
}

/**
 * Finishes or undoes an interrupted migration and nothing else: null when there is none.
 * `applyStateMigration` runs it first, so calling it alone is only needed to inspect.
 */
export function recoverStateMigration(
	workspaceRoot: string,
	options: StateMigrationOptions = {},
): MigrationRecovery | null {
	const root = getLetraDir(workspaceRoot);
	return recoverInterruptedMigration(root, createWriteGate({ roots: [root] }), options);
}

/**
 * ITEM-154 R4 (AC9), R5 (AC11, AC12): a migration killed while holding the workspace
 * lock leaves the lock file. It is retired here, both by the recovery of a readable
 * journal and by a new run after the manual procedure for an unreadable one, only
 * when its owner is dead or is the PID a human confirmed with --interrupted-pid, and a
 * copy of it is kept first. A live owner, or a lock not written yet, is left for
 * `checkSource` to refuse. Returns the copy, relative to the data folder.
 *
 * ITEM-154 R7 (AC13): the migration never takes the lock out of its place by itself.
 * It copies the file and checks the copy is the dead owner's; the retirement is done
 * by taking the lock the normal way (`withWorkspaceTransactionLockSync`), the one code
 * every writer uses, with the confirmed PID passed on. A lock that another writer took
 * meanwhile is never moved, removed or left absent by the migration. Making that
 * shared retirement atomic for every writer is ITEM-163.
 */
function retireStaleLock(
	root: string,
	gate: WriteGate,
	options: StateMigrationOptions,
): string | undefined {
	const lock = join(root, WORKSPACE_LOCK);
	if (!existsSync(lock)) return undefined;
	const owner = workspaceTransactionLockOwnerPid(root);
	if (owner === null || owner === process.pid) return undefined;
	if (owner !== options.interruptedPid && isAlive(owner)) return undefined;
	const copy = `${WORKSPACE_LOCK}.stale-${owner}-${new Date().toISOString().replaceAll(":", "-")}`;
	gate.copyFile(lock, join(root, copy));
	if (lockOwnerPid(join(root, copy)) !== owner) {
		// The file copied is a new writer's lock: the copy is not of the dead one.
		gate.remove(join(root, copy));
		return undefined;
	}
	withLock(root, () => undefined, owner === options.interruptedPid ? { retireOwner: owner } : {});
	return copy;
}

/**
 * ITEM-154 security (S2): puts a retired lock back, byte for byte, only where no lock
 * is: the file is created exclusively (`wx`), so a lock another writer took meanwhile
 * is never replaced. Then the copy stays, and the refusal says the lock is taken.
 */
function restoreLock(root: string, gate: WriteGate, copy: string): void {
	const from = join(root, copy);
	try {
		gate.writeFile(join(root, WORKSPACE_LOCK), readFileSync(from), { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
		throw error;
	}
	gate.remove(from);
}

/**
 * ITEM-154 R4 (AC8): a writer that died mid-operation leaves the operation journal.
 * It is concluded (committed: projected; prepared: discarded) by the workspace's own
 * recovery, under its lock, before the manifest is taken: the migration then starts
 * from files that already carry the operation. True when there was one.
 */
function concludePendingOperation(root: string): boolean {
	if (!existsSync(join(root, OPERATION_JOURNAL)) || existsSync(join(root, WORKSPACE_LOCK)))
		return false;
	try {
		recoverWorkspaceTransaction(root);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`WORKSPACE_TRANSACTION_PENDING: ${OPERATION_JOURNAL} guarda uma operação do workspace que não terminou, e concluí-la falhou (${reason}). Nada foi migrado. Pare tudo que grava no workspace, copie a pasta de dados inteira para fora dela e peça ajuda a quem conhece o Letra antes de apagar ${OPERATION_JOURNAL}.`,
			{ cause: error },
		);
	}
	return true;
}

/** True when letra.db carries the marker of the migration whose backup is `backup`. */
function isInstalledBy(target: string, backup: string): boolean {
	try {
		return previousMigration(target)?.backup === backup;
	} catch {
		return false;
	}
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
	const recovery = recoverInterruptedMigration(root, gate, options);
	const previous = previousMigration(target);
	if (previous) {
		refuseLegacyStateAtRoot(root);
		return { ...previous, alreadyMigrated: true, ...(recovery ? { recovery } : {}) };
	}
	const staleLock = recovery?.staleLock ?? retireStaleLock(root, gate, options);
	const concludedOperation = concludePendingOperation(root);
	checkSource(root);
	if (existsSync(join(root, LEGACY)))
		throw new Error("LEGACY_EXISTS: pasta legacy-0.15 já existe.");
	const id = randomUUID();
	// ITEM-154 R7 (AC14): the temporary database lives in a folder of its own, created
	// new and private (0700) by this process, so no other user can put a link there
	// between the checks and the moment SQLite opens it by name.
	const temporaryFolderName = `migration-${id}`;
	const temporaryName = `${temporaryFolderName}/letra.db`;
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
	let installed = false;
	reach("started");
	try {
		// O backup integral precede qualquer gravação no banco temporário.
		for (const path of originals) gate.copyFile(path, join(backup, relative(root, path)));
		for (const [key, hash] of Object.entries(manifest))
			if (sha256File(join(backup, key)) !== hash)
				throw new Error("BACKUP_MISMATCH: cópia divergente.");
		gate.writeFile(join(backup, "manifest.sha256.json"), JSON.stringify(manifest, null, 2));
		reach("backup-verified");
		// The report is shared (printed, audited): the backup is named relative to the data folder.
		// ITEM-154 security (S3): a fresh regular file of this migration, created exclusively
		// (`wx` fails on anything already there, a link included) before SQLite opens it.
		try {
			gate.mkdirExclusive(join(root, temporaryFolderName));
			gate.writeFile(temporary, "", { flag: "wx" });
		} catch (error) {
			// ITEM-154 R8 (AC16): not reserved, so the rollback below leaves the name alone.
			// Something already at the name (EEXIST), or a link there leading out of the
			// data folder (refused by the gate): not a folder this migration created.
			if (
				(error as NodeJS.ErrnoException).code !== "EEXIST" &&
				!(error instanceof WriteOutsideWorkspaceError)
			)
				throw error;
			throw new Error(
				`MIGRATION_TEMPORARY_TAKEN: ${temporaryName} já existia antes de a migração criá-lo, e a migração não abre um banco que não criou. Nada foi instalado.`,
				{ cause: error },
			);
		}
		// Recorded before SQLite writes anything in it: from here the folder is ours.
		journal.temporaryReserved = true;
		gate.replaceFile(join(root, JOURNAL), JSON.stringify(journal, null, 2));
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
			const changes = sourceChanges(root, journal);
			if (changes.length)
				throw new Error(
					`SOURCE_CHANGED: a origem mudou durante a migração (${changes.join("; ")}). Nada foi instalado, e o que foi gravado ficou na pasta de dados${changes.includes(`novo: ${OPERATION_JOURNAL}`) ? `, inclusive ${OPERATION_JOURNAL}, uma operação do workspace ainda não concluída: a próxima execução a conclui antes de tirar o manifesto` : ""}; rode \`letra workspace migrate-state --apply\` de novo quando nada estiver gravando no workspace.`,
				);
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
				gate.rename(join(root, name), join(root, LEGACY, name));
				reach(`moved:${name}`);
			}
			gate.rename(temporary, target);
			// From here on the migration is committed: nothing undoes it any more.
			installed = true;
			removeTemporary(root, gate, journal);
			reach("installed");
			return {
				...report,
				alreadyMigrated: false,
				...(recovery ? { recovery } : {}),
				...(staleLock ? { staleLock } : {}),
				...(concludedOperation ? { concludedOperation } : {}),
			};
		});
		gate.remove(join(root, JOURNAL));
		return result;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		// ITEM-154 R2 (P1-A): after the install only the journal is left to clear, which
		// the next run does. letra.db, legacy-0.15/ and the backup stay as they are.
		// ITEM-154 R3 (P2-A): the rename may have happened even if `installed` was not set.
		if (installed || isInstalledBy(target, backupName))
			throw new Error(
				`MIGRATION_FINALIZE_FAILED: o letra.db já está instalado e conferido, mas a migração não terminou de fechar (${reason}). letra.db, legacy-0.15/, ${backupName}/ e ${JOURNAL} foram mantidos; rode \`letra workspace migrate-state --apply\` de novo para concluir.`,
				{ cause: error },
			);
		try {
			withWorkspaceTransactionLockSync(root, () => rollBack(root, gate, journal));
		} catch (rollbackError) {
			const detail =
				rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
			throw new Error(`${reason} ${detail}`, { cause: error });
		}
		throw error;
	}
}
