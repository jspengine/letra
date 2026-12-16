/**
 * ITEM-141 AC6 (and AC6 of the epic): in a new workspace, items, stages, claims,
 * handoffs, revisions, audit, sessions and health live only in `letra.db`.
 * Nothing else of the state is created: no workflow.json, runs.json,
 * session-log.json, workflow.v*.json, backups/, idempotency or journal files.
 *
 * It runs the real `init`, then real operations, with an isolated home.
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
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

	// ITEM-141 AC11 (review R2, finding 2): the snapshot of an automatic fix used to
	// keep the whole workflow, before and after, in a file under `snapshots/`, and
	// undo/redo wrote that whole workflow back, erasing later changes to other items.
	it("an automatic fix keeps no state in snapshots/, and undo/redo change only what it changed", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { DiagnosticEngine } = await import("../../diagnostics/engine.js");
		const store = operationalStore(project);
		mkdirSync(join(dataDir, "specs", "alpha"), { recursive: true });
		store.apply({
			decide: (current) => {
				const workflow = current.workflow;
				if (!workflow) throw new Error("init stored no workflow");
				const work =
					workflow.stages.find((stage) => stage.zone === "doing") ?? workflow.stages[1];
				if (!work) throw new Error("init stored no work stage");
				workflow.items.push(
					{
						id: "ITEM-1",
						description: "alpha",
						stage: work.id,
						createdAt: new Date().toISOString(),
					},
					{
						id: "ITEM-2",
						description: "other",
						stage: work.id,
						spec: "alpha",
						createdAt: new Date().toISOString(),
					},
				);
				return { result: null, workflow };
			},
		});
		const engine = new DiagnosticEngine(project);
		const output = await engine.runAll();
		const fix = output.fixes.find((entry) => entry.id === "missing-spec-link_ITEM-1");
		expect(fix, JSON.stringify(output)).toBeDefined();
		const item = (id: string) =>
			store.read().workflow!.items.find((candidate) => candidate.id === id)!;
		// The engine queues the fix's write (it may run inside another write's lock).
		await vi.waitFor(() => expect(item("ITEM-1").spec).toBe("alpha"));

		// Nothing under snapshots/ carries the workflow.
		const snapshotsDir = join(dataDir, "snapshots");
		const snapshotFiles = existsSync(snapshotsDir) ? filesUnder(snapshotsDir) : [];
		expect(snapshotFiles.length).toBeGreaterThan(0);
		for (const file of snapshotFiles) {
			const contents = readFileSync(file, "utf8");
			expect(contents).not.toContain('"stages"');
			expect(contents).not.toContain('"items"');
			expect(contents).not.toContain("workflow.json");
		}

		// A later change to another item survives undo and redo.
		const later = "CHANGED AFTER THE FIX";
		store.apply({
			decide: (current) => {
				current.workflow!.items.find(
					(candidate) => candidate.id === "ITEM-2",
				)!.description = later;
				return { result: null, workflow: current.workflow! };
			},
		});
		expect((await engine.undo(fix!.snapshotId)).ok).toBe(true);
		expect(item("ITEM-1").spec).toBeUndefined();
		expect(item("ITEM-2")).toMatchObject({ description: later, spec: "alpha" });
		expect((await engine.redo(fix!.snapshotId)).ok).toBe(true);
		expect(item("ITEM-1").spec).toBe("alpha");
		expect(item("ITEM-2")).toMatchObject({ description: later, spec: "alpha" });

		// The board still shows the fix as before/after of what it changed.
		const shown = engine.listSnapshots().find((snapshot) => snapshot.id === fix!.snapshotId)!;
		const workflowEntry = shown.files.find((file) => file.path === ".letra/workflow.json")!;
		expect(JSON.parse(workflowEntry.after).items).toEqual([{ id: "ITEM-1", spec: "alpha" }]);
		expect(JSON.parse(workflowEntry.before).items).toEqual([{ id: "ITEM-1" }]);
	}, 60_000);

	// ITEM-141 AC13 (review R3, finding 2): when the first automatic link created the
	// `specLinks` map, the change kept the whole map as one value, so undo and redo
	// removed or replaced it, erasing the links other items got afterwards.
	it("undo/redo of the first automatic link keep later specLinks of other items", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { DiagnosticEngine } = await import("../../diagnostics/engine.js");
		const store = operationalStore(project);
		mkdirSync(join(dataDir, "specs", "alpha"), { recursive: true });
		store.apply({
			decide: (current) => {
				const workflow = current.workflow;
				if (!workflow) throw new Error("init stored no workflow");
				const work =
					workflow.stages.find((stage) => stage.zone === "doing") ?? workflow.stages[1];
				if (!work) throw new Error("init stored no work stage");
				// Stored without the key: JSON drops an undefined field.
				workflow.specLinks = undefined;
				workflow.items.push(
					{
						id: "ITEM-1",
						description: "alpha",
						stage: work.id,
						createdAt: new Date().toISOString(),
					},
					{
						id: "ITEM-2",
						description: "other",
						stage: "backlog",
						createdAt: new Date().toISOString(),
					},
					{
						id: "ITEM-3",
						description: "third",
						stage: "backlog",
						createdAt: new Date().toISOString(),
					},
				);
				return { result: null, workflow };
			},
		});
		const engine = new DiagnosticEngine(project);
		const fix = (await engine.runAll()).fixes.find(
			(entry) => entry.id === "missing-spec-link_ITEM-1",
		);
		expect(fix).toBeDefined();
		const workflow = () => store.read().workflow!;
		const item = (id: string) => workflow().items.find((candidate) => candidate.id === id)!;
		await vi.waitFor(() => expect(item("ITEM-1").spec).toBe("alpha"));
		expect(Object.keys(workflow().specLinks ?? {})).toEqual(["alpha"]);

		const link = (id: string, spec: string) =>
			store.apply({
				decide: (current) => {
					const next = current.workflow!;
					next.items.find((candidate) => candidate.id === id)!.spec = spec;
					next.specLinks = {
						...(next.specLinks ?? {}),
						[spec]: { path: `specs/${spec}/spec.md` },
					};
					return { result: null, workflow: next };
				},
			});
		link("ITEM-2", "beta");

		// Undo removes only alpha: ITEM-2 keeps its spec and its registry entry.
		expect((await engine.undo(fix!.snapshotId)).ok).toBe(true);
		expect(item("ITEM-1").spec).toBeUndefined();
		expect(item("ITEM-2").spec).toBe("beta");
		expect(workflow().specLinks).toEqual({ beta: { path: "specs/beta/spec.md" } });

		// A link added between undo and redo survives the redo too.
		link("ITEM-3", "gamma");
		expect((await engine.redo(fix!.snapshotId)).ok).toBe(true);
		expect(item("ITEM-1").spec).toBe("alpha");
		expect(item("ITEM-2").spec).toBe("beta");
		expect(workflow().specLinks).toEqual({
			alpha: { path: "specs/alpha/spec.md" },
			beta: { path: "specs/beta/spec.md" },
			gamma: { path: "specs/gamma/spec.md" },
		});
	}, 60_000);

	it("undo of the first automatic link removes the map it created when nothing else is in it", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { DiagnosticEngine } = await import("../../diagnostics/engine.js");
		const store = operationalStore(project);
		mkdirSync(join(dataDir, "specs", "alpha"), { recursive: true });
		store.apply({
			decide: (current) => {
				const workflow = current.workflow!;
				const work =
					workflow.stages.find((stage) => stage.zone === "doing") ?? workflow.stages[1]!;
				// Stored without the key: JSON drops an undefined field.
				workflow.specLinks = undefined;
				workflow.items.push({
					id: "ITEM-1",
					description: "alpha",
					stage: work.id,
					createdAt: new Date().toISOString(),
				});
				return { result: null, workflow };
			},
		});
		const engine = new DiagnosticEngine(project);
		const fix = (await engine.runAll()).fixes.find(
			(entry) => entry.id === "missing-spec-link_ITEM-1",
		);
		await vi.waitFor(() => expect(store.read().workflow!.specLinks).toBeDefined());

		expect((await engine.undo(fix!.snapshotId)).ok).toBe(true);
		expect(store.read().workflow!.specLinks).toBeUndefined();
		expect((await engine.redo(fix!.snapshotId)).ok).toBe(true);
		expect(store.read().workflow!.specLinks).toEqual({
			alpha: { path: "specs/alpha/spec.md" },
		});
	}, 60_000);

	// R4 finding 3 (P3): two answers of undo/redo that had no case of their own.
	it("undo of a snapshot whose workflow change is gone from the store fails and changes nothing", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { DiagnosticEngine } = await import("../../diagnostics/engine.js");
		const engine = new DiagnosticEngine(project);
		mkdirSync(join(dataDir, "snapshots"), { recursive: true });
		writeFileSync(join(project, "notes.md"), "after");
		const snapshot = {
			id: "1_missing-document",
			timestamp: new Date().toISOString(),
			diagnosticId: "missing-document",
			diagnosticTitle: "missing document",
			files: [{ path: "notes.md", before: "before", after: "after" }],
			state: {
				document: "diagnostics/snapshots/1_missing-document.json",
				itemIds: ["ITEM-1"],
			},
		};
		writeFileSync(join(dataDir, "snapshots", `${snapshot.id}.json`), JSON.stringify(snapshot));
		const before = operationalStore(project).read().workflow;

		expect(await engine.undo(snapshot.id)).toEqual({ ok: false, restoredFiles: [] });
		expect(readFileSync(join(project, "notes.md"), "utf8")).toBe("after");
		expect(operationalStore(project).read().workflow).toEqual(before);
	}, 60_000);

	it("undo of a legacy snapshot restores its project files and ignores the workflow entry", async () => {
		const { project, dataDir } = await newWorkspace();
		const { operationalStore } = await import("../index.js");
		const { DiagnosticEngine } = await import("../../diagnostics/engine.js");
		const engine = new DiagnosticEngine(project);
		mkdirSync(join(dataDir, "snapshots"), { recursive: true });
		writeFileSync(join(project, "notes.md"), "after");
		const snapshot = {
			id: "1_legacy",
			timestamp: new Date().toISOString(),
			diagnosticId: "legacy",
			diagnosticTitle: "legacy",
			files: [
				{ path: ".letra/workflow.json", before: '{"items":[]}', after: '{"items":[]}' },
				{ path: "notes.md", before: "before", after: "after" },
			],
		};
		writeFileSync(join(dataDir, "snapshots", `${snapshot.id}.json`), JSON.stringify(snapshot));
		const before = operationalStore(project).read().workflow;

		expect(await engine.undo(snapshot.id)).toEqual({ ok: true, restoredFiles: ["notes.md"] });
		expect(readFileSync(join(project, "notes.md"), "utf8")).toBe("before");
		expect(existsSync(join(project, ".letra", "workflow.json"))).toBe(false);
		expect(operationalStore(project).read().workflow).toEqual(before);
	}, 60_000);
});
