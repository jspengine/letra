import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The governance files and templates both modes must write (ITEM-12 AC3). */
const GOVERNANCE_FILES = [
	"context.md",
	"constitution.md",
	"glossary.md",
	"lessons-learned.md",
	"config.json",
	"specs/_template.md",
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

	it("AC1: creates the workspace named after the folder and leaves only the link and .gitignore in the project", async () => {
		const { init } = await loadInit();
		const dir = project("meu-projeto");
		await init(dir, { yes: true });

		const dataDir = join(homeDir, ".letra", "workspaces", "meu-projeto");
		expect(existsSync(join(dataDir, "workflow.json"))).toBe(true);
		expect(readFileSync(join(dir, ".letra-link"), "utf8").trim()).toBe(dataDir);
		expect(existsSync(join(dir, ".letra"))).toBe(false);
		const definitions = join(dataDir, "workflow-definitions");
		const published = readdirSync(definitions).some((id) =>
			existsSync(join(definitions, id, "versions", "v1.json")),
		);
		expect(published).toBe(true);
		// Only Letra's link and the git-ignore entry, besides the agent instruction files.
		const letraFiles = readdirSync(dir).filter(
			(name) => name.startsWith(".letra") || name === ".gitignore",
		);
		expect(letraFiles.sort()).toEqual([".gitignore", ".letra-link"]);
		expect(process.exitCode).toBeUndefined();
	});

	it("AC2: --local keeps .letra/ in the project and writes no link", async () => {
		const { init } = await loadInit();
		const dir = project("local-project");
		await init(dir, { yes: true, local: true });
		expect(existsSync(join(dir, ".letra", "context.md"))).toBe(true);
		expect(existsSync(join(dir, ".letra-link"))).toBe(false);
		expect(existsSync(join(homeDir, ".letra", "workspaces", "local-project"))).toBe(false);
	});

	it("AC3: writes the same governance files and templates in both modes", async () => {
		const { init } = await loadInit();
		const external = project("same-a");
		const local = project("same-b");
		await init(external, { yes: true });
		await init(local, { yes: true, local: true });
		const dataDir = join(homeDir, ".letra", "workspaces", "same-a");
		for (const file of GOVERNANCE_FILES) {
			expect(readFileSync(join(dataDir, file), "utf8"), file).toBe(
				readFileSync(join(local, ".letra", file), "utf8"),
			);
		}
	});

	it("AC4: applies the chosen agent tools in the external mode", async () => {
		const { init } = await loadInit();
		const dir = project("with-agents");
		await init(dir, { yes: true, tool: "claude-code" });
		const workflow = JSON.parse(
			readFileSync(
				join(homeDir, ".letra", "workspaces", "with-agents", "workflow.json"),
				"utf8",
			),
		);
		expect(workflow.tools).toEqual(["claude-code"]);
		expect(existsSync(join(dir, "CLAUDE.md"))).toBe(true);
		// ITEM-100: nothing for the tools that were not chosen.
		expect(existsSync(join(dir, ".cursorrules"))).toBe(false);
		expect(existsSync(join(dir, ".windsurfrules"))).toBe(false);
	});

	it("AC5: adds .letra-link to an existing .gitignore once, keeping its lines and line ending", async () => {
		const { init, ensureGitignoreEntry } = await loadInit();
		const dir = project("with-gitignore");
		writeFileSync(join(dir, ".gitignore"), "node_modules\r\ndist", "utf8");
		await init(dir, { yes: true });
		ensureGitignoreEntry(dir, ".letra-link");
		const gitignore = readFileSync(join(dir, ".gitignore"), "utf8");
		expect(gitignore).toBe("node_modules\r\ndist\r\n.letra-link\r\n");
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

	it("AC7: leaves a project that already has .letra-link or .letra/ untouched", async () => {
		const { init } = await loadInit();
		const linked = project("already-linked");
		writeFileSync(join(linked, ".letra-link"), "C:/elsewhere\n", "utf8");
		const local = project("already-local");
		mkdirSync(join(local, ".letra"));
		await init(linked, { yes: true });
		await init(local, { yes: true });
		expect(readdirSync(linked)).toEqual([".letra-link"]);
		expect(readFileSync(join(linked, ".letra-link"), "utf8")).toBe("C:/elsewhere\n");
		expect(readdirSync(local)).toEqual([".letra"]);
		expect(readdirSync(join(local, ".letra"))).toEqual([]);
		expect(existsSync(join(homeDir, ".letra", "workspaces"))).toBe(false);
	});
});
