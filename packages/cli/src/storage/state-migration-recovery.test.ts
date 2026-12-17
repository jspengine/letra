/**
 * ITEM-154 R1 (AC1 of the review): a migration whose process dies at any phase is
 * finished or undone on the next run, or refused with the manual procedure. The
 * process is really killed (SIGKILL in a child), so no catch or finally runs.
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
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkflow } from "../commands/flow-init.js";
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

			expect(recoverStateMigration(root)).toMatchObject({ phase, outcome: "rolled-back" });
			expect(tree(root)).toEqual(before);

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

describe("what recovery refuses, leaving everything in place", () => {
	it("a migration whose process is alive is not touched", async () => {
		const root = workspace();
		await killAt(root, "moved:workflow.json");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		try {
			const journalPath = join(root, "migration-journal.json");
			const journal = JSON.parse(readFileSync(journalPath, "utf8"));
			writeFileSync(journalPath, JSON.stringify({ ...journal, pid: sleeper.pid }));
			const before = tree(root);
			expect(() => recoverStateMigration(root)).toThrow("MIGRATION_IN_PROGRESS");
			expect(() => applyStateMigration(root, "agent:test")).toThrow("MIGRATION_IN_PROGRESS");
			expect(tree(root)).toEqual(before);
		} finally {
			sleeper.kill();
		}
	}, 60_000);

	it("a state file both in the data folder and in legacy-0.15/ is refused with the procedure", async () => {
		const root = workspace();
		await killAt(root, "moved:runtime/runs.json");
		// The child died holding the workspace lock; taking the lock removes it.
		expect(existsSync(join(root, DEAD_LOCK))).toBe(true);
		writeFileSync(join(root, "workflow.json"), "{}");
		const before = tree(root, [DEAD_LOCK]);
		expect(() => recoverStateMigration(root)).toThrow(
			/MIGRATION_INTERRUPTED: workflow\.json existe .*migration-backup-.*manifest\.sha256\.json/,
		);
		expect(tree(root)).toEqual(before);
	}, 60_000);

	it("an unreadable journal is refused with the procedure", async () => {
		const root = workspace();
		await killAt(root, "backup-verified");
		writeFileSync(join(root, "migration-journal.json"), "{trunc");
		const before = tree(root);
		expect(() => applyStateMigration(root, "agent:test")).toThrow(
			/MIGRATION_INTERRUPTED: migration-journal\.json está ilegível.*manifest\.sha256\.json/,
		);
		expect(tree(root)).toEqual(before);
	}, 60_000);
});
