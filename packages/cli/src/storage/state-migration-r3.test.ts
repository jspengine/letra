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
 *
 * ITEM-154 R4. AC8: an operation a writer committed and did not project is concluded
 * before the manifest, or refused when it appears after it. AC9: the lock a killed
 * migration leaves is copied and retired when its owner is dead or confirmed, and the
 * procedure says so. AC10: WAL/SHM beside an absent or empty letra.db is inconclusive.
 *
 * ITEM-154 R5. AC11: with a readable journal, the recovery copies the dead migration's
 * lock before retiring it. AC12: the --interrupted-pid the refusal recommends lets the
 * recovery through, for that PID only.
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
import {
	commitWorkspaceTransaction,
	isWorkspaceTransactionCommitted,
	setWorkspaceTransactionFailureInjectorForTests,
} from "./files/workspace-transaction.js";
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

const DEAD_LOCK = "/runtime/workspace-transaction.lock";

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
			// The child died holding the workspace lock; the procedure does not touch it.
			expect(existsSync(join(root, DEAD_LOCK))).toBe(true);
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
			const { [DEAD_LOCK]: deadLock, ...restored } = tree(root);
			expect(restored).toEqual(original);

			// The dead lock does not block the next run (it used to answer WORKSPACE_BUSY):
			// it is copied, then retired.
			const result = applyStateMigration(root, "agent:test");
			expect(result.alreadyMigrated).toBe(false);
			expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
			expect(sha256(join(root, result.staleLock as string))).toBe(deadLock);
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

describe("ITEM-154 R3: the workspace lock left by a dead migration", () => {
	it("a lock whose owner is alive still refuses, and nothing changes", () => {
		const root = workspace();
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		try {
			writeFileSync(
				join(root, DEAD_LOCK),
				JSON.stringify({ pid: sleeper.pid, createdAt: new Date().toISOString() }),
			);
			const before = tree(root);
			expect(refusalOf(() => applyStateMigration(root, "agent:test"))).toMatch(
				/^WORKSPACE_BUSY: runtime\/workspace-transaction\.lock/,
			);
			expect(tree(root)).toEqual(before);
		} finally {
			sleeper.kill();
		}
	});

	it("a lock whose owner is dead is copied, retired, and the migration runs", async () => {
		const root = workspace();
		const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
		await new Promise((resolve) => dead.on("close", resolve));
		const contents = JSON.stringify({ pid: dead.pid, createdAt: new Date().toISOString() });
		writeFileSync(join(root, DEAD_LOCK), contents);
		const result = applyStateMigration(root, "agent:test");
		expect(result.alreadyMigrated).toBe(false);
		expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
		expect(result.staleLock).toMatch(
			new RegExp(`^runtime/workspace-transaction\\.lock\\.stale-${dead.pid}-`),
		);
		expect(readFileSync(join(root, result.staleLock as string), "utf8")).toBe(contents);
	});

	it("a live owner is named, with the confirmation; --interrupted-pid retires only that one", () => {
		const root = workspace();
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		try {
			const contents = JSON.stringify({
				pid: sleeper.pid,
				createdAt: new Date().toISOString(),
			});
			writeFileSync(join(root, DEAD_LOCK), contents);
			const before = tree(root);
			const message = refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(message).toContain(`pertence ao processo ${sleeper.pid}, que está ativo`);
			expect(message).toContain("Não apague a trava nem encerre esse processo");
			expect(message).toContain(
				`letra workspace migrate-state --apply --interrupted-pid ${sleeper.pid}`,
			);
			// Another PID confirmed does not unlock this one.
			expect(
				refusalOf(() =>
					applyStateMigration(root, "agent:test", {
						interruptedPid: (sleeper.pid as number) + 1,
					}),
				),
			).toMatch(/^WORKSPACE_BUSY: runtime\/workspace-transaction\.lock/);
			expect(tree(root)).toEqual(before);

			const result = applyStateMigration(root, "agent:test", {
				interruptedPid: sleeper.pid,
			});
			expect(result.alreadyMigrated).toBe(false);
			expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
			expect(readFileSync(join(root, result.staleLock as string), "utf8")).toBe(contents);
		} finally {
			sleeper.kill();
		}
	});

	it("the procedure for an unreadable journal tells what to do with the lock", () => {
		const root = workspace();
		writeFileSync(join(root, "migration-journal.json"), "{trunc");
		const message = refusalOf(() => applyStateMigration(root, "agent:test"));
		expect(message).toContain("Não apague runtime/workspace-transaction.lock");
		expect(message).toMatch(/guarda uma cópia dela e a retira sozinha/);
	});
});

describe("ITEM-154 R4 AC8: an operation committed by a writer and not yet projected", () => {
	/** Commits a new description of ITEM-1 and dies, as a writer would, before projecting it. */
	function commitWithoutProjecting(root: string, description: string): void {
		const path = join(root, "workflow.json");
		const current = readFileSync(path, "utf8");
		const workflow = JSON.parse(current);
		workflow.items[0].description = description;
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point === "after-commit-marker") throw new Error("writer died after the commit");
		});
		try {
			expect(() =>
				commitWorkspaceTransaction(root, {
					transactionId: "tx-during-migration",
					writes: [
						{
							path: "workflow.json",
							expectedHash: createHash("sha256").update(current).digest("hex"),
							contents: JSON.stringify(workflow),
						},
					],
					validate: () => undefined,
				}),
			).toThrow("writer died after the commit");
		} finally {
			setWorkspaceTransactionFailureInjectorForTests();
		}
		expect(readFileSync(path, "utf8")).toBe(current);
		expect(isWorkspaceTransactionCommitted(root, "tx-during-migration")).toBe(true);
	}

	function descriptionInDatabase(root: string): string | undefined {
		const store = createSqliteStore(join(root, "letra.db"));
		try {
			return store.read().workflow?.items.find((item) => item.id === "ITEM-1")?.description;
		} finally {
			store.close();
		}
	}

	it("committed after the manifest: refused, nothing installed, the journal kept byte for byte; the next run concludes it and migrates it", () => {
		const root = workspace();
		const original = tree(root);
		let journal = "";
		const message = refusalOf(() =>
			applyStateMigration(root, "agent:test", {
				onPhase: at("database-verified", () => {
					commitWithoutProjecting(root, "Committed during migration");
					journal = readFileSync(
						join(root, "runtime/workspace-transaction.json"),
						"utf8",
					);
				}),
			}),
		);
		expect(message).toMatch(/^SOURCE_CHANGED: /);
		expect(message).toContain("novo: runtime/workspace-transaction.json");
		expect(message).toMatch(/a próxima execução a conclui antes de tirar o manifesto/);
		// Rolled back: originals untouched, no letra.db, no backup; the journal where the writer left it.
		expect(tree(root)).toEqual({
			...original,
			"/runtime/workspace-transaction.json": sha256(
				join(root, "runtime/workspace-transaction.json"),
			),
		});
		expect(readFileSync(join(root, "runtime/workspace-transaction.json"), "utf8")).toBe(
			journal,
		);

		const result = applyStateMigration(root, "agent:test");
		expect(result.alreadyMigrated).toBe(false);
		expect(result.concludedOperation).toBe(true);
		for (const entity of Object.values(result.entities))
			expect(entity.destination).toEqual(entity.source);
		expect(descriptionInDatabase(root)).toBe("Committed during migration");
		expect(existsSync(join(root, "runtime/workspace-transaction.json"))).toBe(false);
		const backedUp = JSON.parse(
			readFileSync(join(root, result.backup as string, "workflow.json"), "utf8"),
		);
		expect(backedUp.items[0].description).toBe("Committed during migration");
	});

	it("committed before the run: concluded under the lock before the manifest, and migrated", () => {
		const root = workspace();
		commitWithoutProjecting(root, "Committed before migration");
		const result = applyStateMigration(root, "agent:test");
		expect(result.concludedOperation).toBe(true);
		expect(descriptionInDatabase(root)).toBe("Committed before migration");
		const backup = result.backup as string;
		expect(existsSync(join(root, backup, "runtime/workspace-transaction.json"))).toBe(false);
	});
});

describe("ITEM-154 R4 AC10: sidecars beside an absent or empty letra.db", () => {
	const cases = DESTINATIONS.flatMap((destination) =>
		["-wal", "-shm", "-journal"].map((suffix) => [destination, suffix] as const),
	);

	it.each(cases)(
		"letra.db %s with letra.db%s and an unreadable journal: inconclusive, preserve and ask for help",
		(destination, suffix) => {
			const root = workspace(destination);
			writeFileSync(join(root, "migration-journal.json"), "{trunc");
			writeFileSync(join(root, `letra.db${suffix}`), "synthetic sidecar bytes");
			const before = tree(root);
			const message = refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(tree(root)).toEqual(before);
			expect(message).toMatch(/Não dá para saber pelo letra\.db se a migração foi instalada/);
			expect(message).toContain(`letra.db${suffix}`);
			expect(message).toMatch(/não apague, não copie e não mova nada/);
			expect(message).not.toMatch(/não foi instalada/);
			expect(message).not.toMatch(/copie os arquivos dele de volta/i);
		},
	);

	it.each(cases.filter(([destination]) => destination !== "schema-only"))(
		"letra.db %s with letra.db%s and no journal: the migration and the preview refuse, changing nothing",
		(destination, suffix) => {
			const root = workspace(destination);
			writeFileSync(join(root, `letra.db${suffix}`), "synthetic sidecar bytes");
			const before = tree(root);
			for (const action of [
				() => applyStateMigration(root, "agent:test"),
				() => previewStateMigration(root),
			])
				expect(refusalOf(action)).toMatch(
					new RegExp(
						`^DATABASE_INCONCLUSIVE: .*letra\\.db${suffix}.*Nada foi alterado\\.`,
					),
				);
			expect(tree(root)).toEqual(before);
		},
	);
});

describe("ITEM-154 R5 AC11: the recovery of a readable journal keeps a copy of the lock", () => {
	it.each(DESTINATIONS)(
		"letra.db %s, killed before the install: applyStateMigration copies the lock, retires it and migrates",
		async (destination) => {
			const root = workspace(destination);
			const original = tree(root);
			await killAt(root, "moved:runtime/runs.json");
			const lock = readFileSync(join(root, DEAD_LOCK), "utf8");
			const result = applyStateMigration(root, "agent:test");
			expect(result.recovery?.outcome).toBe("rolled-back");
			expect(result.staleLock).toBe(result.recovery?.staleLock);
			expect(result.staleLock).toMatch(/^runtime\/workspace-transaction\.lock\.stale-\d+-/);
			expect(readFileSync(join(root, result.staleLock as string), "utf8")).toBe(lock);
			expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
			expectInstalled(root, original);
		},
		60_000,
	);

	it.each(DESTINATIONS)(
		"letra.db %s, killed before the install: recoverStateMigration alone copies the lock too",
		async (destination) => {
			const root = workspace(destination);
			await killAt(root, "moved:runtime/runs.json");
			const lock = readFileSync(join(root, DEAD_LOCK), "utf8");
			const recovery = recoverStateMigration(root);
			expect(recovery?.outcome).toBe("rolled-back");
			expect(readFileSync(join(root, recovery?.staleLock as string), "utf8")).toBe(lock);
			expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
		},
		60_000,
	);
});

describe("ITEM-154 R5 AC12: the --interrupted-pid the refusal recommends lets the recovery through", () => {
	/** A migration killed before the install, whose PID was then given to a live program. */
	async function reused(destination: Destination) {
		const root = workspace(destination);
		const original = tree(root);
		await killAt(root, "moved:runtime/runs.json");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		const pid = sleeper.pid as number;
		for (const name of ["migration-journal.json", DEAD_LOCK]) {
			const path = join(root, name);
			const value = JSON.parse(readFileSync(path, "utf8")) as { pid: number };
			writeFileSync(path, JSON.stringify({ ...value, pid }));
		}
		return { root, original, pid, sleeper };
	}

	it.each(DESTINATIONS)(
		"letra.db %s: the refusal names the command, and the command recovers and migrates",
		async (destination) => {
			const { root, original, pid, sleeper } = await reused(destination);
			try {
				const before = tree(root);
				const message = refusalOf(() => applyStateMigration(root, "agent:test"));
				expect(message).toMatch(/^MIGRATION_IN_PROGRESS: /);
				expect(message).toContain(
					`letra workspace migrate-state --apply --interrupted-pid ${pid}`,
				);
				expect(tree(root)).toEqual(before);

				const lock = readFileSync(join(root, DEAD_LOCK), "utf8");
				const result = applyStateMigration(root, "agent:test", { interruptedPid: pid });
				expect(result.recovery?.outcome).toBe("rolled-back");
				expect(result.staleLock).toMatch(
					new RegExp(`^runtime/workspace-transaction\\.lock\\.stale-${pid}-`),
				);
				expect(readFileSync(join(root, result.staleLock as string), "utf8")).toBe(lock);
				expect(existsSync(join(root, DEAD_LOCK))).toBe(false);
				expectInstalled(root, original);
			} finally {
				sleeper.kill();
			}
		},
		60_000,
	);

	it.each(DESTINATIONS)(
		"letra.db %s: another PID confirmed does not unlock this one, and nothing changes",
		async (destination) => {
			const { root, pid, sleeper } = await reused(destination);
			try {
				const before = tree(root);
				expect(
					refusalOf(() =>
						applyStateMigration(root, "agent:test", { interruptedPid: pid + 1 }),
					),
				).toMatch(/^MIGRATION_IN_PROGRESS: /);
				expect(
					refusalOf(() => recoverStateMigration(root, { interruptedPid: pid + 1 })),
				).toMatch(/^MIGRATION_IN_PROGRESS: /);
				expect(tree(root)).toEqual(before);
			} finally {
				sleeper.kill();
			}
		},
		60_000,
	);

	it.each(["", "{}"])(
		"the journal's PID confirmed while the lock does not name its owner (%j): WORKSPACE_BUSY, nothing changes",
		async (contents) => {
			const { root, pid, sleeper } = await reused("absent");
			try {
				writeFileSync(join(root, DEAD_LOCK), contents);
				const before = tree(root);
				const message = refusalOf(() =>
					applyStateMigration(root, "agent:test", { interruptedPid: pid }),
				);
				expect(message).toMatch(/^WORKSPACE_BUSY: runtime\/workspace-transaction\.lock/);
				expect(message).toContain("não informa o processo dono");
				expect(tree(root)).toEqual(before);
			} finally {
				sleeper.kill();
			}
		},
		60_000,
	);

	it("the journal's PID confirmed while the lock belongs to another live program: WORKSPACE_BUSY names it, nothing changes", async () => {
		const { root, pid, sleeper } = await reused("absent");
		const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		try {
			writeFileSync(
				join(root, DEAD_LOCK),
				JSON.stringify({ pid: other.pid, createdAt: new Date().toISOString() }),
			);
			const before = tree(root);
			const message = refusalOf(() =>
				applyStateMigration(root, "agent:test", { interruptedPid: pid }),
			);
			expect(message).toMatch(/^WORKSPACE_BUSY: runtime\/workspace-transaction\.lock/);
			expect(message).toContain(`pertence ao processo ${other.pid}, que está ativo`);
			expect(tree(root)).toEqual(before);
		} finally {
			sleeper.kill();
			other.kill();
		}
	}, 60_000);
});
