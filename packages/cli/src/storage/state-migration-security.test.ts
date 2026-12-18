/**
 * ITEM-154 security review (SECURITY_ITEM-154.md).
 *
 * S1: a readable migration journal is checked whole before the recovery acts on it:
 * the temporary and the backup it removes are the names its id gives them, and the
 * keys of its manifest are files of the data folder, never artifacts or outside it.
 *
 * S2: the dead lock is moved (the very file that was checked), and a lock put back
 * never replaces a lock another writer took meanwhile.
 *
 * S3: SQLite never opens a database, or a sidecar, through a link; the migration
 * creates its temporary database exclusively before opening it.
 *
 * S4: the tampered workflow version is named relative to the data folder.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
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
import { applyStateMigration, type MigrationPhase } from "./state-migration.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LOCK = "runtime/workspace-transaction.lock";

function folder(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

function workspace(): string {
	const root = folder("letra-state-sec-");
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-sec", name: "sec", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	mkdirSync(join(root, "runtime"));
	writeFileSync(
		join(root, "runtime/runs.json"),
		JSON.stringify({ schemaVersion: 1, runs: [{ id: "run-1", itemId: "ITEM-1" }] }),
	);
	writeFileSync(
		join(root, "session-log.json"),
		JSON.stringify({
			entries: [
				{
					id: "log-1",
					timestamp: "2025-01-01T00:00:00Z",
					action: "manual",
					description: "x",
				},
			],
		}),
	);
	mkdirSync(join(root, "specs/article"), { recursive: true });
	writeFileSync(join(root, "specs/article/spec.md"), "# Artigo original");
	return root;
}

function tree(root: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => {
				const path = join(e.parentPath, e.name);
				return [
					path.slice(root.length).replaceAll("\\", "/"),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				];
			}),
	);
}

function refusalOf(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected a refusal");
}

const require = createRequire(import.meta.url);
const tsx = pathToFileURL(
	join(dirname(require.resolve("tsx/package.json")), "dist/loader.mjs"),
).href;
const migration = pathToFileURL(join(import.meta.dirname, "state-migration.ts")).href;

/** A migration killed (SIGKILL, no catch runs) right after reaching `phase`. */
async function killAt(root: string, phase: MigrationPhase): Promise<void> {
	const script = join(folder("letra-state-sec-script-"), "migrate.mts");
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
		spawn(process.execPath, ["--import", tsx, script], { stdio: "ignore" }).on(
			"close",
			resolve,
		);
	});
	expect(code, `the migration ran past ${phase}`).not.toBe(0);
}

function journalOf(root: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(root, "migration-journal.json"), "utf8"));
}

function rewriteJournal(root: string, change: (journal: Record<string, unknown>) => void): void {
	const journal = journalOf(root);
	change(journal);
	writeFileSync(join(root, "migration-journal.json"), JSON.stringify(journal, null, 2));
}

/** A PID that no process has: one that just ended. */
function deadPid(): number {
	return spawnSync(process.execPath, ["-e", ""]).pid as number;
}

/** A symlink, or a skip where the system does not let this user make one. */
function linkOrSkip(target: string, path: string, skip: () => void): void {
	try {
		symlinkSync(target, path, "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") skip();
		throw error;
	}
}

describe(
	"ITEM-154 security S1: a readable journal is checked whole before anything is done",
	{ timeout: 60_000 },
	() => {
		const set = (field: string, value: unknown) => (journal: Record<string, unknown>) => {
			journal[field] = value;
		};
		const manifestKey = (key: string) => (journal: Record<string, unknown>) => {
			journal.manifest = { ...(journal.manifest as object), [key]: "0".repeat(64) };
		};
		const cases: Array<[string, (journal: Record<string, unknown>) => void, RegExp]> = [
			["temporary names an original", set("temporary", "workspace.json"), /temporary não é/],
			["backup names a folder of originals", set("backup", "specs"), /backup não é/],
			["backup names the data folder itself", set("backup", "."), /backup não é/],
			["the id is not a UUID", set("id", "../x"), /id não é um UUID/],
			["the phase is unknown", set("phase", "moved:specs"), /fase desconhecida/],
			["the PID is not a process number", set("pid", -1), /pid não é/],
			[
				"a manifest key leaves the data folder",
				manifestKey("../outside.json"),
				/caminho inválido/,
			],
			["a manifest key is absolute", manifestKey("/etc/hosts"), /caminho inválido/],
			["a manifest key has a drive", manifestKey("C:/Windows/win.ini"), /caminho inválido/],
			[
				"a manifest key uses backslashes",
				manifestKey("specs\\article\\spec.md"),
				/caminho inválido/,
			],
			[
				"a manifest key is in legacy-0.15/",
				manifestKey("legacy-0.15/workflow.json"),
				/artefato da migração/,
			],
			[
				"a manifest key is the journal",
				manifestKey("migration-journal.json"),
				/artefato da migração/,
			],
			[
				"a manifest hash is not sha256",
				(j) => {
					j.manifest = { ...(j.manifest as object), "workspace.json": "abc" };
				},
				/hash inválido/,
			],
		];

		it.each(cases)("%s: refused, nothing changed", async (_, change, reason) => {
			const root = workspace();
			await killAt(root, "moved:runtime/runs.json");
			rewriteJournal(root, change);
			const before = tree(root);
			const message = refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(message).toMatch(
				/^MIGRATION_INTERRUPTED: migration-journal\.json é legível mas não é coerente/,
			);
			expect(message).toMatch(reason);
			expect(message).toMatch(/nada foi alterado/);
			expect(tree(root)).toEqual(before);
		});

		it("the same journal, untouched, recovers", async () => {
			const root = workspace();
			await killAt(root, "moved:runtime/runs.json");
			expect(applyStateMigration(root, "agent:test").recovery?.outcome).toBe("rolled-back");
		});
	},
);

describe(
	"ITEM-154 security S2: the lock is never taken from, or put over, another writer",
	{ timeout: 60_000 },
	() => {
		it("a writer that takes a new lock between the check and the move keeps it", async () => {
			const root = workspace();
			await killAt(root, "moved:runtime/runs.json");
			const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
				stdio: "ignore",
			});
			const newer = JSON.stringify({ pid: sleeper.pid, createdAt: new Date().toISOString() });
			try {
				const create = writeGate.createWriteGate;
				vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
					const gate = create(options);
					return {
						...gate,
						rename(from: string, to: string) {
							// The interleaving: the dead lock is retired by another writer, which
							// takes the lock, right before this migration moves the file.
							if (
								from.endsWith("workspace-transaction.lock") &&
								to.includes(".stale-")
							)
								writeFileSync(from, newer);
							return gate.rename(from, to);
						},
					};
				});
				const before = tree(root);
				const message = refusalOf(() => applyStateMigration(root, "agent:test"));
				expect(message).toMatch(/^WORKSPACE_BUSY: /);
				expect(message).toContain(String(sleeper.pid));
				expect(readFileSync(join(root, LOCK), "utf8")).toBe(newer);
				expect(
					readdirSync(join(root, "runtime")).filter((n) => n.includes(".stale-")),
				).toEqual([]);
				const after = tree(root);
				delete before[`/${LOCK}`];
				delete after[`/${LOCK}`];
				expect(after).toEqual(before);
			} finally {
				sleeper.kill();
			}
		});

		it("a refusal does not put the dead lock over a lock taken meanwhile; the copy stays", async () => {
			const root = workspace();
			await killAt(root, "moved:runtime/runs.json");
			const dead = readFileSync(join(root, LOCK));
			// The rollback refuses: workflow.json is both at the root and in legacy-0.15/.
			cpSync(join(root, "legacy-0.15/workflow.json"), join(root, "workflow.json"));
			const newer = JSON.stringify({
				pid: process.ppid,
				createdAt: new Date().toISOString(),
			});
			const create = writeGate.createWriteGate;
			vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
				const gate = create(options);
				return {
					...gate,
					writeFile(...args: Parameters<writeGate.WriteGate["writeFile"]>) {
						const [path] = args;
						// Another writer takes the lock right before it would be put back.
						if (path.endsWith("workspace-transaction.lock")) writeFileSync(path, newer);
						return gate.writeFile(...args);
					},
				};
			});
			const message = refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(message).toMatch(/workflow\.json existe na pasta de dados e em legacy-0\.15\//);
			expect(readFileSync(join(root, LOCK), "utf8")).toBe(newer);
			const copies = readdirSync(join(root, "runtime")).filter((n) => n.includes(".stale-"));
			expect(copies).toHaveLength(1);
			expect(readFileSync(join(root, "runtime", copies[0] as string))).toEqual(dead);
		});

		it("with no other writer, the refusal puts the lock back byte for byte and keeps no copy", async () => {
			const root = workspace();
			await killAt(root, "moved:runtime/runs.json");
			cpSync(join(root, "legacy-0.15/workflow.json"), join(root, "workflow.json"));
			const before = tree(root);
			refusalOf(() => applyStateMigration(root, "agent:test"));
			expect(tree(root)).toEqual(before);
		});
	},
);

describe("ITEM-154 security S3: SQLite opens no database through a link", () => {
	it.for(["letra.db", "letra.db-wal", "letra.db-shm", "letra.db-journal"])(
		"%s as a link to a file outside the folder: refused, the outside file untouched",
		(name, ctx) => {
			const root = folder("letra-state-sec-db-");
			const outside = join(folder("letra-state-sec-outside-"), "target");
			writeFileSync(outside, "outside bytes");
			linkOrSkip(outside, join(root, name), () => ctx.skip());
			expect(() => createSqliteStore(join(root, "letra.db")).read()).toThrow(
				/DATABASE_LINK_REFUSED/,
			);
			expect(readFileSync(outside, "utf8")).toBe("outside bytes");
		},
	);

	const plantedLinks: Array<[string, RegExp]> = [
		["outside the folder", /WRITE_OUTSIDE_WORKSPACE|EEXIST/],
		["to an original inside the folder", /EEXIST/],
	];
	it.for(plantedLinks)(
		"the migration refuses a link planted at its temporary database, pointing %s, writing nothing through it",
		([where, refusal], ctx) => {
			const root = workspace();
			const target = where.startsWith("outside")
				? join(folder("letra-state-sec-outside-"), "target")
				: join(root, "specs/article/spec.md");
			if (where.startsWith("outside")) writeFileSync(target, "outside bytes");
			const bytes = readFileSync(target, "utf8");
			const message = refusalOf(() =>
				applyStateMigration(root, "agent:test", {
					onPhase: (phase) => {
						if (phase !== "backup-verified") return;
						const temporary = journalOf(root).temporary as string;
						linkOrSkip(target, join(root, temporary), () => ctx.skip());
					},
				}),
			);
			expect(message).toMatch(refusal);
			expect(readFileSync(target, "utf8")).toBe(bytes);
		},
	);
});

describe("ITEM-154 security S4: refusals name files relative to the data folder", () => {
	it("a tampered workflow version is named without the machine's path", () => {
		const root = workspace();
		mkdirSync(join(root, "workflow-definitions/default/versions"), { recursive: true });
		writeFileSync(
			join(root, "workflow-definitions/default/versions/v1.json"),
			JSON.stringify({ version: 1, content: { stages: [] }, contentHash: "0".repeat(64) }),
		);
		const message = refusalOf(() => applyStateMigration(root, "agent:test"));
		expect(message).toBe(
			"WORKFLOW_CONTENT_TAMPERED: workflow-definitions/default/versions/v1.json",
		);
		expect(message).not.toContain(root);
		expect(existsSync(join(root, "migration-journal.json"))).toBe(false);
	});
});

describe("ITEM-154 security: a PID that does not exist is still a dead owner", () => {
	it("a lock left by a PID that ended is moved aside and the migration installs", () => {
		const root = workspace();
		const pid = deadPid();
		writeFileSync(
			join(root, LOCK),
			JSON.stringify({ pid, createdAt: "2026-12-18T00:00:00.000Z" }),
		);
		const lock = readFileSync(join(root, LOCK), "utf8");
		const result = applyStateMigration(root, "agent:test");
		expect(result.staleLock).toMatch(
			new RegExp(`^runtime/workspace-transaction\\.lock\\.stale-${pid}-`),
		);
		expect(readFileSync(join(root, result.staleLock as string), "utf8")).toBe(lock);
		expect(existsSync(join(root, LOCK))).toBe(false);
	});
});
