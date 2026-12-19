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
	closeSync,
	openSync,
	readdirSync,
	rmSync,
	statSync,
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
import {
	applyStateMigration,
	type MigrationPhase,
	recoverStateMigration,
} from "./state-migration.js";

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
		/**
		 * R7 (AC13): writer B retires the dead lock and takes its own, either before the
		 * migration copies the file or right after, before the migration takes the lock.
		 * B's lock never leaves its place: same inode at the end, the migration never
		 * renames or removes the lock path, and a third writer C that tries to take the
		 * lock at those moments always finds it taken.
		 */
		const interleavings: Array<["before" | "after"]> = [["before"], ["after"]];
		it.for(interleavings)(
			"writer B takes the lock %s the migration copies it: B keeps it, C never finds it free",
			async ([when]) => {
				const root = workspace();
				await killAt(root, "moved:runtime/runs.json");
				const dead = readFileSync(join(root, LOCK));
				const b = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
					stdio: "ignore",
				});
				const lockOfB = JSON.stringify({ pid: b.pid, createdAt: new Date().toISOString() });
				const lock = join(root, LOCK);
				let inodeOfB = -1;
				const takeAsB = () => {
					rmSync(lock);
					writeFileSync(lock, lockOfB, { flag: "wx" });
					inodeOfB = statSync(lock).ino;
				};
				const cFindsItTaken: boolean[] = [];
				const tryAsC = () => {
					try {
						closeSync(openSync(lock, "wx"));
						cFindsItTaken.push(false);
					} catch (error) {
						cFindsItTaken.push((error as NodeJS.ErrnoException).code === "EEXIST");
					}
				};
				const touchedLock: string[] = [];
				try {
					const create = writeGate.createWriteGate;
					vi.spyOn(writeGate, "createWriteGate").mockImplementation((options) => {
						const gate = create(options);
						return {
							...gate,
							copyFile(from: string, to: string) {
								const isLock = from === lock && to.includes(".stale-");
								if (isLock && when === "before") takeAsB();
								if (isLock) tryAsC();
								const copied = gate.copyFile(from, to);
								if (isLock && when === "after") takeAsB();
								if (isLock) tryAsC();
								return copied;
							},
							rename(from: string, to: string) {
								if (from === lock || to === lock)
									touchedLock.push(`rename ${from}`);
								return gate.rename(from, to);
							},
							remove(path: string, opts?: { recursive?: boolean }) {
								if (path === lock) touchedLock.push(`remove ${path}`);
								return gate.remove(path, opts);
							},
						};
					});
					const message = refusalOf(() => applyStateMigration(root, "agent:test"));
					tryAsC();
					expect(message).toMatch(/^WORKSPACE_BUSY: /);
					expect(message).toContain(String(b.pid));
					expect(readFileSync(lock, "utf8")).toBe(lockOfB);
					expect(statSync(lock).ino).toBe(inodeOfB);
					expect(touchedLock).toEqual([]);
					expect(cFindsItTaken.length).toBeGreaterThanOrEqual(3);
					expect(cFindsItTaken.every(Boolean)).toBe(true);
					const copies = readdirSync(join(root, "runtime")).filter((n) =>
						n.includes(".stale-"),
					);
					if (when === "before") expect(copies).toEqual([]);
					else {
						// The copy taken before B came is the dead lock, kept byte for byte.
						expect(copies).toHaveLength(1);
						expect(readFileSync(join(root, "runtime", copies[0] as string))).toEqual(
							dead,
						);
					}
				} finally {
					b.kill();
				}
			},
		);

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

	/**
	 * R7 (AC14): the temporary database is in a folder this migration creates, new and
	 * private. Anything already at that folder's name, a link included, is refused
	 * before SQLite opens anything, and nothing is written through it.
	 */
	const planted: Array<["a folder holding a link outside" | "a link to a folder outside"]> = [
		["a folder holding a link outside"],
		["a link to a folder outside"],
	];
	it.for(planted)(
		"%s at the temporary folder's name: refused, nothing written through it",
		([what], ctx) => {
			const root = workspace();
			const outside = folder("letra-state-sec-outside-");
			writeFileSync(join(outside, "letra.db"), "outside bytes");
			const message = refusalOf(() =>
				applyStateMigration(root, "agent:test", {
					onPhase: (phase) => {
						if (phase !== "backup-verified") return;
						const temporary = journalOf(root).temporary as string;
						const privateFolder = join(root, dirname(temporary));
						if (what === "a link to a folder outside") {
							try {
								symlinkSync(outside, privateFolder, "dir");
							} catch (error) {
								if ((error as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
								throw error;
							}
						} else {
							mkdirSync(privateFolder);
							linkOrSkip(join(outside, "letra.db"), join(root, temporary), () =>
								ctx.skip(),
							);
						}
					},
				}),
			);
			expect(message).toMatch(/MIGRATION_TEMPORARY_TAKEN|WRITE_OUTSIDE_WORKSPACE/);
			expect(message).not.toContain(root);
			expect(readFileSync(join(outside, "letra.db"), "utf8")).toBe("outside bytes");
			expect(existsSync(join(root, "letra.db"))).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"the temporary folder is private to the user (0700) while SQLite writes in it",
		(ctx) => {
			const root = workspace();
			// A filesystem that keeps no Unix modes (a Windows drive under WSL) cannot show it.
			const probe = join(folder("letra-state-sec-mode-"), "probe");
			mkdirSync(probe, { mode: 0o700 });
			if ((statSync(probe).mode & 0o777) !== 0o700) ctx.skip();
			const modes: number[] = [];
			applyStateMigration(root, "agent:test", {
				onPhase: (phase) => {
					if (phase !== "database-verified") return;
					const temporary = journalOf(root).temporary as string;
					expect(temporary).toMatch(/^migration-[0-9a-f-]{36}\/letra\.db$/);
					modes.push(statSync(join(root, dirname(temporary))).mode & 0o777);
				},
			});
			expect(modes).toEqual([0o700]);
			// Installed: the private folder is gone with the temporary database.
			expect(
				readdirSync(root).filter((name) => /^migration-[0-9a-f-]{36}$/.test(name)),
			).toEqual([]);
		},
	);
});

describe(
	"ITEM-154 R8 AC16: the cleanup removes only what the migration created",
	{ timeout: 60_000 },
	() => {
		const TEMPORARY_FOLDER = /^migration-[0-9a-f-]{36}$/;

		/** A regular folder at the temporary folder's name, with a database and its sidecars. */
		function occupy(root: string, temporary: string): void {
			mkdirSync(join(root, dirname(temporary)));
			writeFileSync(join(root, temporary), "someone else's database");
			writeFileSync(join(root, `${temporary}-wal`), "someone else's wal");
			writeFileSync(join(root, `${temporary}-shm`), "someone else's shm");
		}

		function snapshotOf(root: string, folderName: string): Record<string, string> {
			const all = tree(root);
			return Object.fromEntries(
				Object.entries(all).filter(([key]) => key.startsWith(`/${folderName}/`)),
			);
		}

		it("an occupied folder is refused and left byte for byte; the migration is undone", () => {
			const root = workspace();
			const original = tree(root);
			let occupied = "";
			const message = refusalOf(() =>
				applyStateMigration(root, "agent:test", {
					onPhase: (phase) => {
						if (phase !== "backup-verified") return;
						const temporary = journalOf(root).temporary as string;
						occupy(root, temporary);
						occupied = dirname(temporary);
					},
				}),
			);
			expect(message).toMatch(/^MIGRATION_TEMPORARY_TAKEN: /);
			const kept = snapshotOf(root, occupied);
			expect(Object.keys(kept).sort()).toEqual(
				["letra.db", "letra.db-shm", "letra.db-wal"].map((name) => `/${occupied}/${name}`),
			);
			expect(readFileSync(join(root, occupied, "letra.db"), "utf8")).toBe(
				"someone else's database",
			);
			// Everything else is as it was before the migration: undone, journal and backup gone.
			const rest = Object.fromEntries(
				Object.entries(tree(root)).filter(([key]) => !key.startsWith(`/${occupied}/`)),
			);
			expect(rest).toEqual(original);
		});

		it("a journal that stopped before the reservation leaves an occupied folder alone on recovery", async () => {
			const root = workspace();
			await killAt(root, "backup-verified");
			const journal = journalOf(root);
			expect(journal.temporaryReserved).toBeUndefined();
			occupy(root, journal.temporary as string);
			const occupied = dirname(journal.temporary as string);
			const before = snapshotOf(root, occupied);
			expect(recoverStateMigration(root)?.outcome).toBe("rolled-back");
			expect(snapshotOf(root, occupied)).toEqual(before);
		});

		it("a journal that recorded the reservation removes its own folder on recovery", async () => {
			const root = workspace();
			await killAt(root, "database-verified");
			expect(journalOf(root).temporaryReserved).toBe(true);
			expect(readdirSync(root).some((name) => TEMPORARY_FOLDER.test(name))).toBe(true);
			expect(recoverStateMigration(root)?.outcome).toBe("rolled-back");
			expect(readdirSync(root).filter((name) => TEMPORARY_FOLDER.test(name))).toEqual([]);
		});

		it("a 0.16.0 journal, with the temporary database at the root, still removes it", async () => {
			const root = workspace();
			await killAt(root, "backup-verified");
			rewriteJournal(root, (journal) => {
				journal.temporary = `migration-${journal.id}.db`;
			});
			const temporary = journalOf(root).temporary as string;
			writeFileSync(join(root, temporary), "temporary of 0.16.0");
			writeFileSync(join(root, `${temporary}-wal`), "wal of 0.16.0");
			expect(recoverStateMigration(root)?.outcome).toBe("rolled-back");
			expect(existsSync(join(root, temporary))).toBe(false);
			expect(existsSync(join(root, `${temporary}-wal`))).toBe(false);
		});

		it("temporaryReserved, when present, must be true", async () => {
			const root = workspace();
			await killAt(root, "backup-verified");
			rewriteJournal(root, (journal) => {
				journal.temporaryReserved = "yes";
			});
			const before = tree(root);
			expect(refusalOf(() => applyStateMigration(root, "agent:test"))).toMatch(
				/não é coerente \(temporaryReserved não é true\)/,
			);
			expect(tree(root)).toEqual(before);
		});
	},
);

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
