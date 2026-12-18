/**
 * ITEM-154 R1 (AC1 of the review): a migration whose process dies at any phase is
 * finished or undone on the next run, or refused with the manual procedure. The
 * process is really killed (SIGKILL in a child), so no catch or finally runs.
 *
 * ITEM-154 R2 (AC3 to AC5): failures inside the migration process, refusals that
 * change nothing, and the diagnosis and manual procedure the refusals give.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWorkflow } from "../commands/flow-init.js";
import { workflowWith } from "./contract/store-contract.js";
import * as writeGate from "../write-gate/index.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";
import {
	type MigrationPhase,
	applyStateMigration,
	previewStateMigration,
	recoverStateMigration,
} from "./state-migration.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Destination = "absent" | "zero-bytes" | "schema-only";

/** A 0.15 data folder with every state file the migration moves. */
function workspace(destination: Destination = "absent"): string {
	const root = mkdtempSync(join(tmpdir(), "letra-state-recovery-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-recovery", name: "recovery", folders: [] }),
	);
	writeFileSync(
		join(root, "workflow.json"),
		JSON.stringify(
			workflowWith([{ id: "ITEM-1", reworkHistory: [{ reason: "revisar" }] } as never]),
		),
	);
	mkdirSync(join(root, "runtime"));
	writeFileSync(
		join(root, "runtime/runs.json"),
		JSON.stringify({ schemaVersion: 1, runs: [{ id: "run-1", itemId: "ITEM-1" }] }),
	);
	mkdirSync(join(root, "operations"));
	writeFileSync(
		join(root, "operations/idempotency.json"),
		'{"retry":{"fingerprint":"original"}}',
	);
	writeFileSync(
		join(root, "session-log.json"),
		JSON.stringify({
			entries: [
				{
					id: "log-original",
					timestamp: "2025-01-01T00:00:00Z",
					action: "manual",
					description: "Histórico original",
				},
			],
		}),
	);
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

const DEAD_LOCK = "/runtime/workspace-transaction.lock";

/** sha256 by file; `except` leaves out paths whose change is expected. */
function tree(root: string, except: string[] = []): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.filter(
				(e) =>
					!except.includes(
						join(e.parentPath, e.name).slice(root.length).replaceAll("\\", "/"),
					),
			)
			.map((e) => {
				const path = join(e.parentPath, e.name);
				return [
					path.slice(root.length).replaceAll("\\", "/"),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				];
			}),
	);
}

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const migration = pathToFileURL(join(import.meta.dirname, "state-migration.ts")).href;

/** Runs the migration in a child process and kills it with SIGKILL right after `phase`. */
async function killAt(root: string, phase: MigrationPhase): Promise<void> {
	const scripts = mkdtempSync(join(tmpdir(), "letra-state-recovery-script-"));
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
	const journal = JSON.parse(readFileSync(join(root, "migration-journal.json"), "utf8"));
	expect(journal.phase).toBe(phase);
}

const BEFORE_INSTALL: MigrationPhase[] = [
	"started",
	"backup-verified",
	"database-verified",
	"moved:workflow.json",
	"moved:runtime/runs.json",
	"moved:operations/idempotency.json",
	"moved:session-log.json",
];

describe("migration killed before the database is installed", () => {
	const cases: [MigrationPhase, Destination][] = [
		...BEFORE_INSTALL.map((phase): [MigrationPhase, Destination] => [phase, "absent"]),
		["database-verified", "zero-bytes"],
		["moved:runtime/runs.json", "zero-bytes"],
		["database-verified", "schema-only"],
		["moved:runtime/runs.json", "schema-only"],
	];
	it.each(cases)(
		"after %s (letra.db %s): the next run undoes it byte for byte, then migrates",
		async (phase, destination) => {
			const root = workspace(destination);
			const before = tree(root);
			await killAt(root, phase);
			expect(tree(root)).not.toEqual(before);
			expect(() => previewStateMigration(root)).toThrow("MIGRATION_INTERRUPTED");

			// The lock is held only while files move: the phases before it leave none.
			const lock = existsSync(join(root, DEAD_LOCK))
				? readFileSync(join(root, DEAD_LOCK), "utf8")
				: undefined;
			const recovery = recoverStateMigration(root);
			expect(recovery).toMatchObject({ phase, outcome: "rolled-back" });
			// R5 (AC11): the dead migration's lock is kept as a copy, and nothing else differs.
			const { [`/${recovery?.staleLock}`]: copy, ...restored } = tree(root);
			if (lock === undefined) expect(recovery?.staleLock).toBeUndefined();
			else {
				expect(copy).toBeDefined();
				expect(readFileSync(join(root, recovery?.staleLock as string), "utf8")).toBe(lock);
			}
			expect(restored).toEqual(before);

			const result = applyStateMigration(root, "agent:after-crash");
			expect(result.alreadyMigrated).toBe(false);
			for (const entity of Object.values(result.entities))
				expect(entity.destination).toEqual(entity.source);
			expect(loadWorkflow(root)?.items[0]?.reworkHistory).toEqual([{ reason: "revisar" }]);
			expect(existsSync(join(root, "migration-journal.json"))).toBe(false);
			expect(readdirSync(root).filter((name) => name.startsWith("migration-"))).toEqual([
				result.backup,
			]);
		},
		60_000,
	);

	it("applyStateMigration recovers by itself and reports the recovery", async () => {
		const root = workspace();
		await killAt(root, "moved:operations/idempotency.json");
		const result = applyStateMigration(root, "agent:after-crash");
		expect(result).toMatchObject({
			alreadyMigrated: false,
			recovery: { phase: "moved:operations/idempotency.json", outcome: "rolled-back" },
		});
		expect(readFileSync(join(root, "legacy-0.15/operations/idempotency.json"), "utf8")).toBe(
			'{"retry":{"fingerprint":"original"}}',
		);
	}, 60_000);
});

describe("migration killed after the database is installed", () => {
	it.each(["absent", "zero-bytes", "schema-only"] as Destination[])(
		"letra.db %s: the next run only clears the journal and answers already migrated",
		async (destination) => {
			const root = workspace(destination);
			const original = readFileSync(join(root, "workflow.json"));
			await killAt(root, "installed");
			expect(recoverStateMigration(root)).toMatchObject({
				phase: "installed",
				outcome: "completed",
			});
			expect(existsSync(join(root, "migration-journal.json"))).toBe(false);
			const settled = tree(root);
			expect(applyStateMigration(root, "agent:after-crash").alreadyMigrated).toBe(true);
			expect(tree(root)).toEqual(settled);
			expect(readFileSync(join(root, "legacy-0.15/workflow.json"))).toEqual(original);
			expect(loadWorkflow(root)?.items[0]?.id).toBe("ITEM-1");
		},
		60_000,
	);
});

/** Files the install moves out of the data folder: not at the root once installed. */
const STATE_AT_ROOT = [
	"/workflow.json",
	"/runtime/runs.json",
	"/operations/idempotency.json",
	"/session-log.json",
];

function without(snapshot: Record<string, string>, ...keys: string[]) {
	return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !keys.includes(key)));
}

/** Installed and intact: the 0.15 state only in legacy-0.15/, the backup whole, the marker in letra.db. */
function expectInstalled(root: string, original: Record<string, string>): void {
	const now = tree(root);
	for (const key of STATE_AT_ROOT) {
		expect(now[key], key).toBeUndefined();
		expect(now[`/legacy-0.15${key}`], key).toBe(original[key]);
	}
	const backup = readdirSync(root).filter((name) => name.startsWith("migration-backup-"));
	expect(backup).toHaveLength(1);
	for (const [key, hash] of Object.entries(original))
		expect(now[`/${backup[0]}${key}`], key).toBe(hash);
}

function hasMarker(root: string): boolean {
	const store = createSqliteStore(join(root, "letra.db"));
	try {
		return store.readDocument("migrations/state-0.15-to-0.16.json") !== null;
	} finally {
		store.close();
	}
}

/** Makes the write gate fail (as an I/O error would) for the operations `fail` picks. */
function failingGate(fail: (operation: string, path: string) => boolean) {
	const original = writeGate.createWriteGate;
	return vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
		const gate = original(options);
		return new Proxy(gate, {
			get(target, property, receiver) {
				const value = Reflect.get(target, property, receiver);
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (fail(String(property), String(args[0])))
						throw new Error(`EIO: falha injetada em ${String(property)}`);
					return value.apply(target, args);
				};
			},
		});
	});
}

const failAt =
	(phase: MigrationPhase, before?: () => void) =>
	(reached: MigrationPhase): void => {
		if (reached !== phase) return;
		before?.();
		throw new Error(`EIO: falha injetada depois de ${phase}`);
	};

describe("ITEM-154 R2 AC3: failures inside the migration process", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["absent", "zero-bytes", "schema-only"] as Destination[])(
		"letra.db %s: an error recording the install keeps letra.db, legacy-0.15/ and the backup, and the next run concludes",
		(destination) => {
			const root = workspace(destination);
			const original = tree(root);
			expect(() =>
				applyStateMigration(root, "agent:test", { onPhase: failAt("installed") }),
			).toThrow(/^MIGRATION_FINALIZE_FAILED: .*EIO: falha injetada depois de installed/);
			const failed = tree(root);
			expectInstalled(root, without(original, "/letra.db"));
			expect(failed["/migration-journal.json"]).toBeDefined();

			expect(applyStateMigration(root, "agent:test")).toMatchObject({
				alreadyMigrated: true,
				recovery: { phase: "installed", outcome: "completed" },
			});
			expect(tree(root)).toEqual(without(failed, "/migration-journal.json"));
			expect(hasMarker(root)).toBe(true);
		},
	);

	it("an error removing the journal after the install keeps everything and the next run concludes", () => {
		const root = workspace();
		const original = tree(root);
		let failures = 0;
		const spy = failingGate(
			(operation, path) =>
				operation === "remove" &&
				path.endsWith("migration-journal.json") &&
				failures++ === 0,
		);
		expect(() => applyStateMigration(root, "agent:test")).toThrow(
			/^MIGRATION_FINALIZE_FAILED: .*EIO: falha injetada em remove/,
		);
		spy.mockRestore();
		expectInstalled(root, original);
		expect(recoverStateMigration(root)).toMatchObject({ outcome: "completed" });
		expect(existsSync(join(root, "migration-journal.json"))).toBe(false);
		expectInstalled(root, original);
	});

	it.each(["absent", "zero-bytes", "schema-only"] as Destination[])(
		"letra.db %s: an exception before the install rolls back byte for byte",
		(destination) => {
			const root = workspace(destination);
			const original = tree(root);
			expect(() =>
				applyStateMigration(root, "agent:test", {
					onPhase: failAt("moved:runtime/runs.json"),
				}),
			).toThrow(/^EIO: falha injetada depois de moved:runtime\/runs\.json$/);
			expect(tree(root)).toEqual(original);
		},
	);

	it("a moved original that no longer matches keeps the backup and the journal, and nothing moves", () => {
		const root = workspace();
		let atFailure: Record<string, string> = {};
		expect(() =>
			applyStateMigration(root, "agent:test", {
				onPhase: failAt("moved:workflow.json", () => {
					writeFileSync(join(root, "legacy-0.15/workflow.json"), "{}");
					atFailure = tree(root, [DEAD_LOCK]);
				}),
			}),
		).toThrow(
			/^EIO: .* MIGRATION_INTERRUPTED: workflow\.json não confere com o manifesto .* Nada foi alterado\./,
		);
		expect(tree(root)).toEqual(atFailure);
		expect(Object.keys(atFailure).some((key) => key.startsWith("/migration-backup-"))).toBe(
			true,
		);
		expect(atFailure["/migration-journal.json"]).toBeDefined();
	});

	it("a failure in the middle of the rollback keeps the backup and the journal, and a new run resumes it", () => {
		const root = workspace();
		const original = tree(root);
		let failures = 0;
		const spy = failingGate(
			(operation, path) =>
				operation === "rename" &&
				path.replaceAll("\\", "/").endsWith("legacy-0.15/runtime/runs.json") &&
				failures++ === 0,
		);
		expect(() =>
			applyStateMigration(root, "agent:test", {
				onPhase: failAt("moved:operations/idempotency.json"),
			}),
		).toThrow(/ROLLBACK_INCOMPLETE: EIO: falha injetada em rename.* foram mantidos/);
		spy.mockRestore();
		const halfway = tree(root);
		expect(halfway["/workflow.json"]).toBe(original["/workflow.json"]);
		expect(halfway["/legacy-0.15/runtime/runs.json"]).toBe(original["/runtime/runs.json"]);
		expect(halfway["/migration-journal.json"]).toBeDefined();
		expect(Object.keys(halfway).some((key) => key.startsWith("/migration-backup-"))).toBe(true);

		expect(recoverStateMigration(root)).toMatchObject({ outcome: "rolled-back" });
		expect(tree(root)).toEqual(original);
	});
});

describe("ITEM-154 R2 AC3: the backup outlives a rollback that does not check", () => {
	afterEach(() => vi.restoreAllMocks());

	it("a file that comes back different keeps the backup and the journal", () => {
		const root = workspace();
		const original = writeGate.createWriteGate;
		// The move back "succeeds" but leaves other bytes, as a faulty disk or copy would.
		vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
			const gate = original(options);
			return {
				...gate,
				rename(from: string, to: string) {
					const moved = gate.rename(from, to);
					if (from.replaceAll("\\", "/").endsWith("legacy-0.15/workflow.json"))
						writeFileSync(to, "{}");
					return moved;
				},
			};
		});
		expect(() =>
			applyStateMigration(root, "agent:test", {
				onPhase: failAt("moved:runtime/runs.json"),
			}),
		).toThrow(
			/ROLLBACK_INCOMPLETE: workflow\.json não confere com o manifesto .* migration-backup-[0-9a-f-]+\/ e migration-journal\.json foram mantidos/,
		);
		const after = tree(root);
		const backup = readdirSync(root).find((name) => name.startsWith("migration-backup-"));
		expect(backup).toBeDefined();
		expect(after[`/${backup}/manifest.sha256.json`]).toBeDefined();
		expect(after["/migration-journal.json"]).toBeDefined();
	});
});

describe("ITEM-154 R2 AC4: refusals change nothing", () => {
	async function interrupted(): Promise<string> {
		const root = workspace();
		await killAt(root, "moved:runtime/runs.json");
		// The child died holding the workspace lock.
		expect(existsSync(join(root, DEAD_LOCK))).toBe(true);
		return root;
	}

	it.each([
		[
			"a state file both in the data folder and in legacy-0.15/",
			(root: string) => writeFileSync(join(root, "workflow.json"), "{}"),
			/MIGRATION_INTERRUPTED: workflow\.json existe na pasta de dados e em legacy-0\.15\/\. Nada foi alterado\./,
		],
		[
			"a file in legacy-0.15/ the migration did not move",
			(root: string) => writeFileSync(join(root, "legacy-0.15/foreign.txt"), "alheio"),
			/MIGRATION_INTERRUPTED: legacy-0\.15\/ tem arquivos que a migração não moveu: foreign\.txt\. Nada foi alterado\./,
		],
		[
			"an original at the root that no longer matches the manifest",
			(root: string) => writeFileSync(join(root, "specs/article/spec.md"), "# Alterado"),
			/MIGRATION_INTERRUPTED: specs\/article\/spec\.md não confere com o manifesto .* Nada foi alterado\./,
		],
		[
			"a moved original that no longer matches the manifest",
			(root: string) => writeFileSync(join(root, "legacy-0.15/workflow.json"), "{}"),
			/MIGRATION_INTERRUPTED: workflow\.json não confere com o manifesto .* Nada foi alterado\./,
		],
	])(
		"%s is refused before anything moves",
		async (_, change, refusal) => {
			const root = await interrupted();
			change(root);
			// R5: the dead lock is copied before the lock is taken; a refusal puts it back.
			const before = tree(root);
			expect(() => recoverStateMigration(root)).toThrow(refusal);
			expect(tree(root)).toEqual(before);
			expect(() => applyStateMigration(root, "agent:test")).toThrow(refusal);
			expect(tree(root)).toEqual(before);
		},
		60_000,
	);

	it("an unreadable journal is refused before anything moves", async () => {
		const root = await interrupted();
		writeFileSync(join(root, "migration-journal.json"), "{trunc");
		const before = tree(root);
		expect(() => applyStateMigration(root, "agent:test")).toThrow(
			/^MIGRATION_INTERRUPTED: migration-journal\.json está ilegível, e nada foi alterado\./,
		);
		expect(tree(root)).toEqual(before);
	}, 60_000);

	it("the simulation of an interrupted migration writes nothing", async () => {
		const root = await interrupted();
		const before = tree(root);
		expect(() => previewStateMigration(root)).toThrow("MIGRATION_INTERRUPTED");
		expect(tree(root)).toEqual(before);
	}, 60_000);
});

describe("ITEM-154 R2 AC5: diagnosis and manual procedure", () => {
	it("a live process in the journal is not touched, nor is the human told to end it", async () => {
		const root = workspace();
		const original = tree(root);
		await killAt(root, "moved:workflow.json");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		try {
			const pid = sleeper.pid as number;
			const journalPath = join(root, "migration-journal.json");
			const journal = JSON.parse(readFileSync(journalPath, "utf8"));
			writeFileSync(journalPath, JSON.stringify({ ...journal, pid }));
			const before = tree(root);
			let message = "";
			try {
				applyStateMigration(root, "agent:test");
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toMatch(/^MIGRATION_IN_PROGRESS: /);
			expect(message).toContain("Não encerre esse processo.");
			expect(message).toContain(`--interrupted-pid ${pid}`);
			expect(message).not.toMatch(/encerre-o/);
			expect(tree(root)).toEqual(before);
			// Another PID confirmed by the human does not unlock this one.
			expect(() => recoverStateMigration(root, { interruptedPid: pid + 1 })).toThrow(
				"MIGRATION_IN_PROGRESS",
			);
			expect(tree(root)).toEqual(before);

			const recovery = recoverStateMigration(root, { interruptedPid: pid });
			expect(recovery).toMatchObject({ outcome: "rolled-back" });
			const { [`/${recovery?.staleLock}`]: copy, ...restored } = tree(root);
			expect(copy).toBeDefined();
			expect(restored).toEqual(original);
		} finally {
			sleeper.kill();
		}
	}, 60_000);

	function refusalOf(action: () => unknown): string {
		try {
			action();
		} catch (error) {
			return (error as Error).message;
		}
		throw new Error("expected a refusal");
	}

	it("without a journal: only a backup whose manifest checks, and help when none does", async () => {
		const root = workspace();
		await killAt(root, "backup-verified");
		writeFileSync(join(root, "migration-journal.json"), "{trunc");
		const message = refusalOf(() => recoverStateMigration(root));
		expect(message).toMatch(
			/\(1\) Pare tudo que grava no workspace.*\(2\) Copie a pasta de dados inteira.*\(3\) O letra\.db não tem a marca da migração.*\(4\) .*manifest\.sha256\.json.*Se nenhuma pasta passar nessa conferência.*não apague nada e peça ajuda.*\(5\) .*confira os hashes restaurados com o manifesto e só então apague.*\(6\) Não apague runtime\/workspace-transaction\.lock.*\(7\) Rode/,
		);
	}, 60_000);

	it("nothing moved yet: the backup is not copied over the live files", async () => {
		const root = workspace();
		await killAt(root, "started");
		writeFileSync(join(root, "specs/article/spec.md"), "# Gravado durante a migração");
		const message = refusalOf(() => recoverStateMigration(root));
		expect(message).toMatch(
			/Nenhum arquivo de estado saiu da raiz.*Não copie migration-backup-[0-9a-f-]+\/ por cima deles; nessa fase ele nem estava completo\..*Se não souber explicar a diferença, não apague nada e peça ajuda\./,
		);
		expect(message).toMatch(/^MIGRATION_INTERRUPTED: .*\(1\) Pare tudo .*\(2\) Copie a pasta/);
	}, 60_000);

	it("files moved: the backup is checked against its manifest before it is used", async () => {
		const root = workspace();
		await killAt(root, "moved:runtime/runs.json");
		writeFileSync(join(root, "legacy-0.15/workflow.json"), "{}");
		const message = refusalOf(() => recoverStateMigration(root));
		expect(message).toMatch(
			/foi conferido antes de mover os arquivos\. Confira cada arquivo dele com migration-backup-[0-9a-f-]+\/manifest\.sha256\.json; se algum não conferir, não apague nada e peça ajuda.*confira os hashes restaurados com o manifesto e só então apague/,
		);
	}, 60_000);
});
