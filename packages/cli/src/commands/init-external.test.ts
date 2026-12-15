import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedWorkflow } from "../test/stored-workflow.js";

/** The governance files and templates both modes must write (ITEM-12 AC3). */
const GOVERNANCE_FILES = [
	"context.md",
	"constitution.md",
	"glossary.md",
	"constraints.md",
	"config.json",
];

describe("init keeps Letra data outside the project by default (ITEM-12)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let previousExitCode: typeof process.exitCode;

	async function loadInit() {
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		// ITEM-69 AC11: publishing the first version is signed; the person at the
		// terminal confirms (same module instance init uses after resetModules).
		(await import("../identity/presence.js")).setHumanPresenceConfirmerForTests(async () => null);
		return import("./init.js");
	}

	function project(name: string): string {
		const dir = join(tmpRoot, name);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	beforeEach(() => {
		tmpRoot = join(
			tmpdir(),
			`letra-init-external-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		homeDir = join(tmpRoot, "home");
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		// A human caller, whatever runtime runs the suite: publishing the first
		// workflow version is a human operation (ITEM-35).
		for (const variable of [
			"AI_AGENT",
			"CLAUDECODE",
			"CODEX_SANDBOX",
			"CODEX_SANDBOX_NETWORK_DISABLED",
			"CURSOR_AGENT",
		]) {
			vi.stubEnv(variable, "");
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("AC1: creates the workspace named after the folder and leaves no Letra marker in the project and registers the folder", async () => {
		const { init } = await loadInit();
		const dir = project("meu-projeto");
		await init(dir, { yes: true });

		const dataDir = join(homeDir, ".letra", "workspaces", "meu-projeto");
		expect(existsSync(join(dataDir, "letra.db"))).toBe(true);
		// ITEM-141 AC6: the state is in the database, not in files.
		for (const gone of ["workflow.json", "runs.json", "session-log.json", "backups"])
			expect(existsSync(join(dataDir, gone))).toBe(false);
		expect(existsSync(join(dir, ".letra-link"))).toBe(false);
		expect(existsSync(join(dir, ".letra"))).toBe(false);
		const registered = JSON.parse(readFileSync(join(dataDir, "workspace.json"), "utf8"));
		expect(registered.folders).toHaveLength(1);
		expect(registered.folders[0].path.replace(/\\/g, "/").toLowerCase()).toBe(dir.replace(/\\/g, "/").toLowerCase());
		const definitions = join(dataDir, "workflow-definitions");
		const published = readdirSync(definitions).some((id) =>
			existsSync(join(definitions, id, "versions", "v1.json")),
		);
		expect(published).toBe(true);
		// Besides the agent instruction files, the project gets no Letra file at all.
		const letraFiles = readdirSync(dir).filter(
			(name) => name.startsWith(".letra") || name === ".gitignore",
		);
		expect(letraFiles).toEqual([]);
		expect(process.exitCode).toBeUndefined();
	});

	it("AC2: init has no --local: the data never goes into the project", async () => {
		const { init } = await loadInit();
		const dir = project("no-local");
		await init(dir, { yes: true });
		expect(existsSync(join(dir, ".letra"))).toBe(false);
		expect(existsSync(join(homeDir, ".letra", "workspaces", "no-local", "context.md"))).toBe(true);
	});

	it("AC4: applies the chosen agent tools in the external mode", async () => {
		const { init } = await loadInit();
		const dir = project("with-agents");
		await init(dir, { yes: true, tool: "claude-code" });
		const workflow = storedWorkflow(join(homeDir, ".letra", "workspaces", "with-agents"));
		expect(workflow.tools).toEqual(["claude-code"]);
		expect(existsSync(join(dir, "CLAUDE.md"))).toBe(true);
		// ITEM-100: nothing for the tools that were not chosen.
		expect(existsSync(join(dir, ".cursorrules"))).toBe(false);
		expect(existsSync(join(dir, ".windsurfrules"))).toBe(false);
	});

	it("AC6: refuses a workspace name in use with WORKSPACE_EXISTS, writing nothing in the project", async () => {
		const { init } = await loadInit();
		mkdirSync(join(homeDir, ".letra", "workspaces", "taken"), { recursive: true });
		const dir = project("taken");
		await init(dir, { yes: true });
		expect(process.exitCode).toBe(1);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("WORKSPACE_EXISTS"));
		expect(readdirSync(dir)).toEqual([]);
	});

	it("AC7: leaves an already registered folder untouched, and ignores the old markers", async () => {
		const { init } = await loadInit();
		const dir = project("registered");
		await init(dir, { yes: true });
		const before = readdirSync(dir).sort();
		process.exitCode = undefined;
		await init(dir, { yes: true, workspace: "another" });
		expect(readdirSync(dir).sort()).toEqual(before);
		expect(existsSync(join(homeDir, ".letra", "workspaces", "another"))).toBe(false);

		// The old markers are no longer read: a folder with only .letra/ is initialized normally.
		const old = project("old-format");
		mkdirSync(join(old, ".letra"));
		await init(old, { yes: true });
		expect(existsSync(join(homeDir, ".letra", "workspaces", "old-format", "letra.db"))).toBe(true);
	});
});
