/**
 * ITEM-154 R3.
 *
 * AC6: a file of the source created, or removed, after the manifest is taken is not
 * left out of letra.db and the backup: the migration refuses under the lock, before
 * anything moves, and the new bytes stay where the writer put them.
 *
 * AC7: with an unreadable journal, the manual procedure tells an installed migration
 * from one to undo by the marker in letra.db, and escalates when letra.db cannot
 * tell. Already migrated is never answered with 0.15 state files back at the root.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as writeGate from "../write-gate/index.js";
import { workflowWith } from "./contract/store-contract.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";
import {
	type MigrationPhase,
	applyStateMigration,
	previewStateMigration,
	recoverStateMigration,
} from "./state-migration.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Destination = "absent" | "zero-bytes" | "schema-only";
const DESTINATIONS: Destination[] = ["absent", "zero-bytes", "schema-only"];

function entry(id: string) {
	return { id, timestamp: "2025-01-01T00:00:00Z", action: "manual", description: id };
}

/** A 0.15 data folder; `logFolder` adds a session-log/ that already has one file. */
function workspace(destination: Destination = "absent", logFolder = false): string {
	const root = mkdtempSync(join(tmpdir(), "letra-state-r3-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-r3", name: "r3", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	mkdirSync(join(root, "runtime"));
	writeFileSync(
		join(root, "runtime/runs.json"),
		JSON.stringify({ schemaVersion: 1, runs: [{ id: "run-1", itemId: "ITEM-1" }] }),
	);
	writeFileSync(
		join(root, "session-log.json"),
		JSON.stringify({ entries: [entry("log-original")] }),
	);
	if (logFolder) {
		mkdirSync(join(root, "session-log"));
		writeFileSync(
			join(root, "session-log/2025-01-01.jsonl"),
			`${JSON.stringify(entry("log-folder"))}\n`,
		);
	}
	mkdirSync(join(root, "specs/article"), { recursive: true });
	writeFileSync(join(root, "specs/article/spec.md"), "# Artigo original");
	if (destination === "zero-bytes") writeFileSync(join(root, "letra.db"), "");
	if (destination === "schema-only") {
		const store = createSqliteStore(join(root, "letra.db"));
		store.read();
		store.close();
	}
	return root;
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** sha256 by file, keyed by the path from the data folder with a leading slash. */
function tree(root: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => {
				const path = join(e.parentPath, e.name);
				return [path.slice(root.length).replaceAll("\\", "/"), sha256(path)];
			}),
	);
}

function auditIds(root: string): string[] {
	const store = createSqliteStore(join(root, "letra.db"));
	try {
		return store.audit().map((e) => e.id);
	} finally {
		store.close();
	}
}

function refusalOf(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected a refusal");
}

const at =
	(phase: MigrationPhase, action: () => void) =>
	(reached: MigrationPhase): void => {
		if (reached === phase) action();
	};

const failAt = (phase: MigrationPhase) =>
	at(phase, () => {
		throw new Error(`EIO: falha injetada depois de ${phase}`);
	});

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const migration = pathToFileURL(join(import.meta.dirname, "state-migration.ts")).href;

/** Runs the migration in a child process and kills it with SIGKILL right after `phase`. */
async function killAt(root: string, phase: MigrationPhase): Promise<void> {
	const scripts = mkdtempSync(join(tmpdir(), "letra-state-r3-script-"));
	roots.push(scripts);
	const script = join(scripts, "migrate.mts");
	writeFileSync(
		script,
		`import { applyStateMigration } from ${JSON.stringify(migration)};
applyStateMigration(${JSON.stringify(root)}, "agent:crash-test", {
	onPhase: (phase) => { if (phase === ${JSON.stringify(phase)}) process.kill(process.pid, "SIGKILL"); },
});
process.exit(0);
`,
	);
	const code = await new Promise<number | null>((resolve) => {
		const child = spawn(process.execPath, ["--import", tsx, script], { stdio: "ignore" });
		child.on("close", (exit) => resolve(exit));
	});
	expect(code, `the migration ran past ${phase}`).not.toBe(0);
}

const STATE_AT_ROOT = [
	"/workflow.json",
	"/runtime/runs.json",
	"/operations/idempotency.json",
	"/session-log.json",
];

/** Installed and intact: no 0.15 state at the root, legacy-0.15/ and the backup whole. */
function expectInstalled(root: string, original: Record<string, string>): void {
	const now = tree(root);
	for (const key of Object.keys(now)) expect(key.startsWith("/session-log/"), key).toBe(false);
	for (const key of STATE_AT_ROOT) {
		expect(now[key], key).toBeUndefined();
		if (original[key]) expect(now[`/legacy-0.15${key}`], key).toBe(original[key]);
	}
	const backup = readdirSync(root).filter((name) => name.startsWith("migration-backup-"));
	expect(backup).toHaveLength(1);
	for (const [key, hash] of Object.entries(original))
		expect(now[`/${backup[0]}${key}`], key).toBe(hash);
}

describe("ITEM-154 R3 AC6: the source set of files is checked under the lock", () => {
	it.each([
		["a new session-log/ folder", false, "session-log/new.jsonl"],
		["a new file in the existing session-log/", true, "session-log/2025-01-02.jsonl"],
	])(
		"%s written after the database is verified is refused, kept, and migrated by the next run",
		(_, logFolder, created) => {
			const root = workspace("absent", logFolder);
			const original = tree(root);
			const bytes = `${JSON.stringify(entry("log-new"))}\n`;
			const message = refusalOf(() =>
				applyStateMigration(root, "agent:test", {
					onPhase: at("database-verified", () => {
						mkdirSync(dirname(join(root, created)), { recursive: true });
						writeFileSync(join(root, created), bytes);
					}),
				}),
			);
			expect(message).toMatch(/^SOURCE_CHANGED: /);
			expect(message).toContain(`novo: ${created}`);
			// Nothing moved, nothing installed; the new bytes are where the writer put them.
			expect(tree(root)).toEqual({
				...original,
				[`/${created}`]: sha256(join(root, created)),
			});
			expect(readFileSync(join(root, created), "utf8")).toBe(bytes);

			const result = applyStateMigration(root, "agent:test");
			expect(result.alreadyMigrated).toBe(false);
			for (const entity of Object.values(result.entities))
				expect(entity.destination).toEqual(entity.source);
			expect(auditIds(root)).toContain("log-new");
			const backup = result.backup as string;
			expect(readFileSync(join(root, backup, created), "utf8")).toBe(bytes);
			expect(readFileSync(join(root, "legacy-0.15", created), "utf8")).toBe(bytes);
		},
	);

	it("a file of the manifest removed after the database is verified is refused and the backup kept", () => {
		const root = workspace();
		const message = refusalOf(() =>
			applyStateMigration(root, "agent:test", {
				onPhase: at("database-verified", () =>
					unlinkSync(join(root, "specs/article/spec.md")),
				),
			}),
		);
		expect(message).toMatch(/^SOURCE_CHANGED: .*removido: specs\/article\/spec\.md/);
		expect(message).toContain("Nada foi alterado.");
		expect(existsSync(join(root, "letra.db"))).toBe(false);
		expect(existsSync(join(root, "legacy-0.15"))).toBe(false);
		expect(existsSync(join(root, "migration-journal.json"))).toBe(true);
		expect(readdirSync(root).some((name) => name.startsWith("migration-backup-"))).toBe(true);
	});
});

describe("ITEM-154 R3 AC7: unreadable journal after the install", () => {
	it.each(DESTINATIONS)(
		"letra.db %s: the procedure concludes, keeps every copy, and the next run answers already migrated",
		(destination) => {
			const root = workspace(destination);
			const original = tree(root);
			expect(() =>
				applyStateMigration(root, "agent:test", { onPhase: failAt("installed") }),
			).toThrow("MIGRATION_FINALIZE_FAILED");
			writeFileSync(join(root, "migration-journal.json"), "{trunc");
			const before = tree(root);
			const message = refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(tree(root)).toEqual(before);
			expect(message).toMatch(
				/^MIGRATION_INTERRUPTED: migration-journal\.json está ilegível/,
			);
			expect(message).toMatch(/O letra\.db tem a marca da migração.*foi instalada/);
			expect(message).toContain("Não copie o backup de volta");
			expect(message).not.toMatch(/copie os arquivos dele de volta/i);

			// The procedure, step by step.
			const copy = mkdtempSync(join(tmpdir(), "letra-state-r3-copy-"));
			roots.push(copy);
			cpSync(root, copy, { recursive: true });
			for (const key of STATE_AT_ROOT) expect(existsSync(join(root, key)), key).toBe(false);
			expect(existsSync(join(root, "session-log"))).toBe(false);
			unlinkSync(join(root, "migration-journal.json"));

			expect(applyStateMigration(root, "agent:test").alreadyMigrated).toBe(true);
			expectInstalled(
				root,
				Object.fromEntries(Object.entries(original).filter(([key]) => key !== "/letra.db")),
			);
			expect(auditIds(root)).toContain("log-original");
		},
	);

	it.each(DESTINATIONS)(
		"letra.db %s, killed before the install: the procedure restores byte for byte and the next run migrates",
		async (destination) => {
			const root = workspace(destination);
			const original = tree(root);
			await killAt(root, "moved:runtime/runs.json");
			writeFileSync(join(root, "migration-journal.json"), "{trunc");
			// The child died holding the workspace lock: part of the interrupted state.
			rmSync(join(root, "runtime/workspace-transaction.lock"), { force: true });
			const message = refusalOf(() => recoverStateMigration(root));
			expect(message).toMatch(/O letra\.db não tem a marca da migração/);
			expect(message).toMatch(/nunca o letra\.db/);

			// The procedure: a backup whose manifest checks, copied back, checked, then cleanup.
			const backup =
				readdirSync(root).find((name) => name.startsWith("migration-backup-")) ?? "";
			expect(backup).not.toBe("");
			const manifest = JSON.parse(
				readFileSync(join(root, backup, "manifest.sha256.json"), "utf8"),
			) as Record<string, string>;
			for (const [key, hash] of Object.entries(manifest))
				expect(sha256(join(root, backup, key)), key).toBe(hash);
			for (const key of Object.keys(manifest)) {
				mkdirSync(dirname(join(root, key)), { recursive: true });
				cpSync(join(root, backup, key), join(root, key));
			}
			for (const [key, hash] of Object.entries(manifest))
				expect(sha256(join(root, key)), key).toBe(hash);
			rmSync(join(root, "legacy-0.15"), { recursive: true, force: true });
			for (const name of readdirSync(root))
				if (name.startsWith("migration-")) rmSync(join(root, name), { recursive: true });
			expect(tree(root)).toEqual(original);

			expect(applyStateMigration(root, "agent:test").alreadyMigrated).toBe(false);
		},
		60_000,
	);

	it("letra.db that cannot tell (a WAL beside it): preserve everything and ask for help", () => {
		const root = workspace();
		expect(() =>
			applyStateMigration(root, "agent:test", { onPhase: failAt("installed") }),
		).toThrow("MIGRATION_FINALIZE_FAILED");
		writeFileSync(join(root, "migration-journal.json"), "{trunc");
		writeFileSync(join(root, "letra.db-wal"), "");
		const before = tree(root);
		const message = refusalOf(() => applyStateMigration(root, "agent:test"));
		expect(tree(root)).toEqual(before);
		expect(message).toMatch(/Não dá para saber pelo letra\.db se a migração foi instalada/);
		expect(message).toMatch(/não apague, não copie e não mova nada/);
		expect(message).not.toMatch(/Rode `letra workspace migrate-state --apply` de novo/);
	});
});

describe("ITEM-154 R3 AC7: never already migrated with 0.15 state at the root", () => {
	it.each(DESTINATIONS)(
		"letra.db %s: a 0.15 state file back at the root beside the marked letra.db is refused",
		(destination) => {
			const root = workspace(destination);
			applyStateMigration(root, "agent:test");
			cpSync(join(root, "legacy-0.15/workflow.json"), join(root, "workflow.json"));
			const before = tree(root);
			for (const action of [
				() => applyStateMigration(root, "agent:test"),
				() => previewStateMigration(root),
			])
				expect(refusalOf(action)).toMatch(
					/^LEGACY_STATE_AT_ROOT: .*workflow\.json.*Nada foi alterado\..*peça ajuda/,
				);
			expect(tree(root)).toEqual(before);
		},
	);
});

describe("ITEM-154 R3 (P2-A): the install is recognized by the marker, not only in memory", () => {
	it.each(DESTINATIONS)(
		"letra.db %s: an exception right after letra.db is renamed keeps everything and the next run concludes",
		(destination) => {
			const root = workspace(destination);
			const original = tree(root);
			const create = writeGate.createWriteGate;
			vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
				const gate = create(options);
				return {
					...gate,
					rename(from: string, to: string) {
						const moved = gate.rename(from, to);
						if (to.endsWith("letra.db"))
							throw new Error("EIO: falha injetada após o rename");
						return moved;
					},
				};
			});
			expect(() => applyStateMigration(root, "agent:test")).toThrow(
				/^MIGRATION_FINALIZE_FAILED: .*EIO: falha injetada após o rename/,
			);
			vi.restoreAllMocks();
			const installed = Object.fromEntries(
				Object.entries(original).filter(([key]) => key !== "/letra.db"),
			);
			expectInstalled(root, installed);
			expect(applyStateMigration(root, "agent:test")).toMatchObject({
				alreadyMigrated: true,
				recovery: { outcome: "completed" },
			});
			expectInstalled(root, installed);
		},
	);
});

describe("ITEM-154 R3 (P3): a cleanup that fails at the end of the rollback says what is left", () => {
	it("the backup removal fails: originals restored, and the next run finishes the cleanup", () => {
		const root = workspace();
		const original = tree(root);
		const create = writeGate.createWriteGate;
		let failures = 0;
		vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
			const gate = create(options);
			return {
				...gate,
				remove(path: string, opts?: { recursive?: boolean }) {
					if (path.includes("migration-backup-") && failures++ === 0)
						throw new Error("EIO: falha injetada ao apagar o backup");
					return gate.remove(path, opts);
				},
			};
		});
		const message = refusalOf(() =>
			applyStateMigration(root, "agent:test", { onPhase: failAt("moved:workflow.json") }),
		);
		expect(message).toMatch(
			/ROLLBACK_CLEANUP_PENDING: os originais voltaram para a pasta de dados e conferem com o manifesto.*migration-backup-[0-9a-f-]+\/ e migration-journal\.json/,
		);
		vi.restoreAllMocks();
		expect(recoverStateMigration(root)).toMatchObject({ outcome: "rolled-back" });
		expect(tree(root)).toEqual(original);
	});
});
