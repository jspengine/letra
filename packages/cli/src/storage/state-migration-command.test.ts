/**
 * ITEM-154 R1 (AC2 of the review): the report the command prints and the audit it
 * writes name the backup relative to the data folder. Checked on the real output of
 * `letra workspace migrate-state --apply`, with no redaction made by the test.
 * ITEM-154 R5 (AC12): the command a MIGRATION_IN_PROGRESS refusal gives, run as given.
 */
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import workspaceCommand from "../commands/workspace.js";
import { workflowWith } from "./contract/store-contract.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";
import { redactMachinePaths } from "./state-migration.js";
import { getLetraDir } from "../workspace/resolver.js";

// Only who may run it is stubbed: a human at a local terminal. The migration is real.
vi.mock("../identity/agent-runtime.js", () => ({
	detectAgentRuntime: () => null,
	resolveCliActor: () => "human:local",
}));
vi.mock("../identity/guard.js", () => ({ requireLocalHumanStrict: () => null }));

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Every spelling of the absolute path a report could carry (raw, JSON-escaped, forward slashes). */
function spellings(path: string): string[] {
	return [path, JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")];
}

it("the printed report and the audit name the backup without the machine's path", async () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});

	await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });

	const output = printed.join("\n");
	const report = JSON.parse(output);
	expect(report.message).toBe("migração concluída");
	expect(report.backup).toMatch(/^migration-backup-[0-9a-f-]{36}$/);
	expect(readFileSync(join(root, report.backup, "workflow.json"))).toEqual(
		readFileSync(join(root, "legacy-0.15/workflow.json")),
	);
	for (const spelling of spellings(root)) expect(output).not.toContain(spelling);

	const store = createSqliteStore(join(root, "letra.db"));
	try {
		const audit = store.audit().find((e) => e.action === "workspace_state_migrated");
		expect(audit?.details).toMatchObject({ actor: "human:local", backup: report.backup });
		const stored = JSON.stringify([
			audit,
			store.readDocument("migrations/state-0.15-to-0.16.json"),
		]);
		for (const spelling of spellings(root)) expect(stored).not.toContain(spelling);
	} finally {
		store.close();
	}
	// Nothing of the database file itself either: the report is stored there too.
	const database = readFileSync(join(root, "letra.db"));
	for (const spelling of spellings(root)) expect(database.includes(spelling)).toBe(false);
});

it("ITEM-154 R2 AC5: the command refuses a live process without telling to end it, and --interrupted-pid unlocks only that one", async () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
		stdio: "ignore",
	});
	const pid = sleeper.pid as number;
	// A migration that stopped at "started": nothing moved, no backup yet.
	writeFileSync(
		join(root, "migration-journal.json"),
		JSON.stringify({
			schemaVersion: 1,
			id: "00000000-0000-4000-8000-00000000c0de",
			actor: "human:local",
			pid,
			startedAt: "2026-12-17T00:00:00.000Z",
			phase: "started",
			temporary: "migration-00000000-0000-4000-8000-00000000c0de.db",
			backup: "migration-backup-00000000-0000-4000-8000-00000000c0de",
			manifest: {},
		}),
	);
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	const exitCode = process.exitCode;
	try {
		await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });
		expect(process.exitCode).toBe(1);
		const refusal = printed.join("\n");
		expect(refusal).toMatch(/^MIGRATION_IN_PROGRESS: /);
		expect(refusal).toContain("Não encerre esse processo.");
		expect(refusal).toContain(`letra workspace migrate-state --apply --interrupted-pid ${pid}`);
		expect(existsSync(join(root, "migration-journal.json"))).toBe(true);

		process.exitCode = exitCode;
		printed.length = 0;
		await workspaceCommand().parseAsync(
			["migrate-state", "--apply", "--interrupted-pid", String(pid)],
			{ from: "user" },
		);
		const report = JSON.parse(printed.join("\n"));
		expect(report).toMatchObject({
			message: "migração concluída",
			recovery: {
				id: "00000000-0000-4000-8000-00000000c0de",
				phase: "started",
				outcome: "rolled-back",
			},
		});
		expect(existsSync(join(root, "migration-journal.json"))).toBe(false);
	} finally {
		process.exitCode = exitCode;
		sleeper.kill();
	}
});

it.each(["0", "-1", "1.5", "abc", "1e3"])(
	"ITEM-154 R3 (P3): --interrupted-pid %s is refused and nothing is migrated",
	async (value) => {
		const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
		roots.push(root);
		writeFileSync(
			join(root, "workspace.json"),
			JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
		);
		writeFileSync(
			join(root, "workflow.json"),
			JSON.stringify(workflowWith([{ id: "ITEM-1" }])),
		);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		const printed: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line: unknown) => {
			printed.push(String(line));
		});
		vi.spyOn(console, "error").mockImplementation((line: unknown) => {
			printed.push(String(line));
		});
		const exitCode = process.exitCode;
		try {
			await workspaceCommand().parseAsync(
				["migrate-state", "--apply", "--interrupted-pid", value],
				{ from: "user" },
			);
			expect(process.exitCode).toBe(1);
			expect(printed.join("\n")).toContain("um inteiro positivo");
			expect(existsSync(join(root, "letra.db"))).toBe(false);
			expect(existsSync(join(root, "workflow.json"))).toBe(true);
		} finally {
			process.exitCode = exitCode;
		}
	},
);

it("ITEM-154 R5 AC12: with the journal and the lock both naming a reused PID, the command the refusal gives recovers and keeps a copy of the lock", async () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
		stdio: "ignore",
	});
	const pid = sleeper.pid as number;
	writeFileSync(
		join(root, "migration-journal.json"),
		JSON.stringify({
			schemaVersion: 1,
			id: "00000000-0000-4000-8000-00000000c0de",
			actor: "human:local",
			pid,
			startedAt: "2026-12-17T00:00:00.000Z",
			phase: "started",
			temporary: "migration-00000000-0000-4000-8000-00000000c0de.db",
			backup: "migration-backup-00000000-0000-4000-8000-00000000c0de",
			manifest: {},
		}),
	);
	const lockPath = join(root, "runtime/workspace-transaction.lock");
	mkdirSync(join(root, "runtime"), { recursive: true });
	const lock = JSON.stringify({ pid, createdAt: "2026-12-17T00:00:00.000Z" });
	writeFileSync(lockPath, lock);
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	const exitCode = process.exitCode;
	try {
		await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });
		expect(process.exitCode).toBe(1);
		const refusal = printed.join("\n");
		expect(refusal).toMatch(/^MIGRATION_IN_PROGRESS: /);
		const command = `letra workspace migrate-state --apply --interrupted-pid ${pid}`;
		expect(refusal).toContain(command);
		expect(readFileSync(lockPath, "utf8")).toBe(lock);

		// The command exactly as the refusal gave it.
		process.exitCode = exitCode;
		printed.length = 0;
		await workspaceCommand().parseAsync(command.split(" ").slice(2), { from: "user" });
		expect(process.exitCode).toBe(exitCode);
		const report = JSON.parse(printed.join("\n"));
		expect(report).toMatchObject({
			message: "migração concluída",
			recovery: {
				id: "00000000-0000-4000-8000-00000000c0de",
				phase: "started",
				outcome: "rolled-back",
			},
		});
		expect(report.staleLock).toMatch(
			new RegExp(`^runtime/workspace-transaction\\.lock\\.stale-${pid}-`),
		);
		expect(readFileSync(join(root, report.staleLock), "utf8")).toBe(lock);
		expect(existsSync(lockPath)).toBe(false);
	} finally {
		process.exitCode = exitCode;
		sleeper.kill();
	}
});

it("ITEM-154 R7 AC15: a filesystem failure is printed without the machine's paths", async (ctx) => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	mkdirSync(join(root, "specs"));
	// A link whose target is gone: reading it for the manifest fails with ENOENT and
	// the absolute path, a real error of the filesystem, not one made by the test.
	try {
		symlinkSync(join(root, "gone"), join(root, "specs/broken.md"), "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
		throw error;
	}
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	const exitCode = process.exitCode;
	try {
		await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });
		expect(process.exitCode).toBe(1);
	} finally {
		process.exitCode = exitCode;
	}
	const output = printed.join("\n");
	expect(output).toMatch(/ENOENT/);
	expect(output).toContain("<pasta de dados>/specs/broken.md");
	for (const spelling of [...spellings(root), ...spellings(homedir())])
		expect(output).not.toContain(spelling);
});

it("ITEM-154 R7 AC15: every spelling of the data folder, the workspace and the home is redacted", () => {
	const home = homedir();
	const workspace = mkdtempSync(join(home, "proj-"));
	roots.push(workspace);
	writeFileSync(
		join(workspace, "workspace.json"),
		JSON.stringify({ id: "ws-redact", name: "redact", folders: [] }),
	);
	const data = getLetraDir(workspace);
	const message = [
		`a ${data}/x.json`,
		`b ${data.replaceAll("\\", "/")}/y`,
		`c ${JSON.stringify(join(data, "z")).slice(1, -1)}`,
		`d ${workspace}/w`,
		`e ${home}/h`,
		"f migration-journal.json",
	].join("\n");
	const redacted = redactMachinePaths(message, workspace);
	for (const spelling of [...spellings(data), ...spellings(workspace), ...spellings(home)])
		expect(redacted).not.toContain(spelling);
	expect(redacted).toContain("<pasta de dados>/x.json");
	expect(redacted).toContain("f migration-journal.json");
	// A folder with no workspace: the refusal that says so is redacted all the same.
	const nowhere = join(home, "nowhere");
	expect(redactMachinePaths(`WORKSPACE_REQUIRED: ${nowhere}`, nowhere)).toBe(
		"WORKSPACE_REQUIRED: <workspace>",
	);
});
