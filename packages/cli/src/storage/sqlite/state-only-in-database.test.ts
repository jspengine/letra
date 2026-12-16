/**
 * ITEM-141 AC6 (and AC6 of the epic): in a new workspace, items, stages, claims,
 * handoffs, revisions, audit, sessions and health live only in `letra.db`.
 * Nothing else of the state is created: no workflow.json, runs.json,
 * session-log.json, workflow.v*.json, backups/, idempotency or journal files.
 *
 * It runs the real `init`, then real operations, with an isolated home.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function filesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

describe("a new workspace keeps its state only in letra.db (ITEM-141 AC6)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let previousExitCode: typeof process.exitCode;

	beforeEach(() => {
		tmpRoot = join(
			tmpdir(),
			`letra-only-db-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		homeDir = join(tmpRoot, "home");
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		for (const variable of [
			"AI_AGENT",
			"CLAUDECODE",
			"CODEX_SANDBOX",
			"CODEX_SANDBOX_NETWORK_DISABLED",
			"CURSOR_AGENT",
		])
			vi.stubEnv(variable, "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	async function newWorkspace() {
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		(await import("../../identity/presence.js")).setHumanPresenceConfirmerForTests(
			async () => null,
		);
		const { init } = await import("../../commands/init.js");
		const project = join(tmpRoot, "projeto");
		mkdirSync(project, { recursive: true });
		await init(project, { yes: true, tool: "claude-code" });
		expect(process.exitCode).toBeUndefined();
		return { project, dataDir: join(homeDir, ".letra", "workspaces", "projeto") };
	}

	it("creates letra.db and none of the state files, and the work lands in the database", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { updateItemOperation } = await import("../../domain-operations/service.js");
		const { resolveFallbackDirection } = await import("../../agent-direction/fallback.js");
		const { saveHealthRecord, loadHealthRecord } = await import("../../health-record.js");
		const { logEntry, loadSessionLog } = await import("../../session-log.js");

		// An item, a recorded operation (state + audit + idempotency), a log line and a health record.
		const store = operationalStore(project);
		store.apply({
			decide: (current) => {
				const workflow = current.workflow;
				if (!workflow) throw new Error("init stored no workflow");
				workflow.items.push({
					id: "ITEM-1",
					description: "first",
					stage: workflow.stages[0]?.id ?? "backlog",
					createdAt: new Date().toISOString(),
				});
				return {
					result: null,
					workflow,
					documents: { "reports/security/ITEM-1.json": "{}" },
				};
			},
		});
		const result = await updateItemOperation(project, {
			itemId: "ITEM-1",
			description: "first, edited",
			actor: "implementer",
			expectedRevision: resolveFallbackDirection(project, { itemId: "ITEM-1" }).revision,
			reason: "estado so no banco",
			idempotencyKey: "only-db",
		});
		logEntry(project, "decision", "a session event", { itemId: "ITEM-1" });
		saveHealthRecord(project, { schemaVersion: 1, lastScanAt: "", entries: [] });

		// Everything is readable through the interface...
		expect(store.recall("only-db")).not.toBeNull();
		expect(store.readDocument("reports/security/ITEM-1.json")).toBe("{}");
		expect(
			loadSessionLog(project).entries.some(
				(entry) => entry.description === "a session event",
			),
		).toBe(true);
		expect(loadHealthRecord(project).entries).toEqual([]);
		expect(result.reasonCode, result.reason).toBe("ITEM_UPDATED");

		// ...and the data directory holds the database and no state file.
		expect(existsSync(join(dataDir, "letra.db"))).toBe(true);
		const files = filesUnder(dataDir).map((path) =>
			relative(dataDir, path).replace(/\\/g, "/"),
		);
		const stateFiles = files.filter(
			(file) =>
				/^workflow\.json$/.test(file) ||
				/^workflow\.v[^/]*\.json$/.test(file) ||
				/(^|\/)runs\.json(\.lock)?$/.test(file) ||
				/(^|\/)session-log(\.json|\/)/.test(file) ||
				/^backups\//.test(file) ||
				/^operations\/idempotency\.json$/.test(file) ||
				/^health-record\.json$/.test(file) ||
				/^reports\/security\//.test(file) ||
				/workspace-transaction/.test(file),
		);
		expect(stateFiles).toEqual([]);
		expect(existsSync(join(dataDir, "backups"))).toBe(false);
	}, 60_000);
});
