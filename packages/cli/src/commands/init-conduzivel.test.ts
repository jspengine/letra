import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADAPTER_IDS, allAdapterFiles, filesForTool } from "./init-tools.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-100 (spec init-conduzivel-por-agente): `letra init` for an agent to drive.

const AGENT_VARIABLES = ["AI_AGENT", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CURSOR_AGENT"];

describe("init sets up only the tools asked for (ITEM-100)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let output: string[];
	let previousExitCode: typeof process.exitCode;

	/** Makes the last step of the init (after the adapters are written) fail, to exercise the rollback. */
	function failAfterAdapters() {
		vi.doMock("../workflow-versions/service.js", async () => ({
			...(await vi.importActual<object>("../workflow-versions/service.js")),
			listWorkflowDefinitions: () => {
				throw new Error("falha simulada");
			},
		}));
	}

	async function loadInit(wizard?: unknown) {
		// Modules imported at the top of this file already resolved the real home: start from a clean graph.
		vi.resetModules();
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		if (wizard) vi.doMock("../tui/init-wizard.js", () => ({ runInitWizard: wizard }));
		(await import("../identity/presence.js")).setHumanPresenceConfirmerForTests(async () => null);
		return import("./init.js");
	}

	function project(name: string): string {
		const dir = join(tmpRoot, name);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	/** Which adapter files exist in the project: the answer to "what did init generate?". */
	function adapterFilesIn(dir: string): string[] {
		return allAdapterFiles().filter((file) => existsSync(join(dir, file))).sort();
	}

	const workspaceDirOf = (name: string) => join(homeDir, ".letra", "workspaces", name);
	const said = () => output.join("\n");

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "letra-init-conduzivel-"));
		useWorkspaceFixture(tmpRoot);
		homeDir = join(tmpRoot, "home");
		output = [];
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
		// A human terminal, whatever runtime runs the suite.
		for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		vi.doUnmock("../tui/init-wizard.js");
		vi.doUnmock("../workflow-versions/service.js");
		vi.doUnmock("node:readline");
		Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	describe("AC1: --tool generates exactly the files of the chosen adapters", () => {
		it.each(ADAPTER_IDS)("external mode, --tool %s", async (tool) => {
			const { init } = await loadInit();
			const dir = project(`ext-${tool}`);
			await init(dir, { yes: true, tool });
			expect(process.exitCode, said()).toBeUndefined();
			expect(adapterFilesIn(dir)).toEqual([...filesForTool(tool)].sort());
			const workflow = JSON.parse(readFileSync(join(workspaceDirOf(`ext-${tool}`), "workflow.json"), "utf8"));
			expect(workflow.tools).toEqual([tool]);
		});

		it("--tool a,b generates the union and records both", async () => {
			const { init } = await loadInit();
			const dir = project("union");
			await init(dir, { yes: true, tool: "claude-code,opencode" });
			expect(adapterFilesIn(dir)).toEqual([...new Set([...filesForTool("claude-code"), ...filesForTool("opencode")])].sort());
			const workflow = JSON.parse(readFileSync(join(workspaceDirOf("union"), "workflow.json"), "utf8"));
			expect(workflow.tools).toEqual(["claude-code", "opencode"]);
		});

		it.each(["cursor", "opencode", "windsurf"])("--tool %s generates only that adapter", async (tool) => {
			const { init } = await loadInit();
			const dir = project(`single-${tool}`);
			await init(dir, { yes: true, tool });
			const expected = new Set(filesForTool(tool));
			const generated = adapterFilesIn(dir);
			expect(generated.length).toBeGreaterThan(0);
			for (const file of generated) expect(expected.has(file)).toBe(true);
		});
	});

	describe("AC2: without --tool the default is the agent, then the project, then none", () => {
		it("uses the agent the init runs in", async () => {
			vi.stubEnv("CLAUDECODE", "1");
			const { init } = await loadInit();
			const dir = project("by-agent");
			await init(dir, { yes: true });
			expect(adapterFilesIn(dir)).toEqual([...filesForTool("claude-code")].sort());
		});

		it("an agent with no adapter falls back to what the project already has", async () => {
			vi.stubEnv("AI_AGENT", "agente-sem-adaptador_1-0_agent");
			const { init } = await loadInit();
			const dir = project("by-project");
			writeFileSync(join(dir, ".cursorrules"), "# regras do usuario\n");
			await init(dir, { yes: true });
			// The user's own `.cursorrules` is only the sign; the tool's files are the rule and the hooks.
			expect(adapterFilesIn(dir)).toEqual(expect.arrayContaining([".cursor/rules/letra.mdc"]));
			for (const file of adapterFilesIn(dir)) expect(filesForTool("cursor")).toContain(file);
		});

		it("with no agent and nothing in the project, generates no tool files and says how to add one", async () => {
			const { init } = await loadInit();
			const dir = project("by-none");
			await init(dir, { yes: true });
			expect(adapterFilesIn(dir)).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(said()).toContain("nenhuma");
			expect(said()).toContain("letra flow workflow adapters");
			const workflow = JSON.parse(readFileSync(join(workspaceDirOf("by-none"), "workflow.json"), "utf8"));
			expect(workflow.tools).toEqual([]);
		});
	});

	describe("AC3: no tool, and refusals that write nothing", () => {
		it("--no-adapters creates the workspace and no tool file", async () => {
			vi.stubEnv("CLAUDECODE", "1");
			const { init } = await loadInit();
			const dir = project("no-adapters");
			await init(dir, { yes: true, adapters: false });
			expect(adapterFilesIn(dir)).toEqual([]);
			expect(existsSync(workspaceDirOf("no-adapters"))).toBe(true);
		});

		it.each([
			["--no-adapters with --tool", { tool: "claude-code", adapters: false }],
			["an unknown --tool", { tool: "nao-existe" }],
			["--tool all (no catch-all exists)", { tool: "all" }],
			["an invalid --type", { type: "desktop" }],
		])("%s exits with 1 and creates nothing", async (_label, flags) => {
			const { init } = await loadInit();
			const dir = project("refused");
			await init(dir, { yes: true, ...flags });
			expect(process.exitCode).toBe(1);
			expect(existsSync(join(dir, ".letra-link"))).toBe(false);
			expect(existsSync(join(dir, ".gitignore"))).toBe(false);
			expect(adapterFilesIn(dir)).toEqual([]);
			expect(existsSync(workspaceDirOf("refused"))).toBe(false);
			if ("tool" in flags && flags.tool === "nao-existe") for (const id of ADAPTER_IDS) expect(said()).toContain(id);
		});
	});

	describe("AC4: the wizard's choice decides the files, not --yes", () => {
		it("the interactive wizard can mark several tools, and they win over the default", async () => {
			// The agent would default to claude-code; the person marked opencode and kiro.
			vi.stubEnv("CLAUDECODE", "1");
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			const wizard = vi.fn(async () => ({ projectType: "cli", tools: ["opencode", "kiro"] }));
			const { init } = await loadInit(wizard);
			const dir = project("wizard");
			await init(dir, {});
			expect(wizard).toHaveBeenCalledWith(expect.objectContaining({ askTools: true, askType: true, tools: ["claude-code"] }));
			expect(adapterFilesIn(dir)).toEqual([...new Set([...filesForTool("opencode"), ...filesForTool("kiro")])].sort());
			expect(adapterFilesIn(dir)).not.toContain("CLAUDE.md");
			const config = JSON.parse(readFileSync(join(workspaceDirOf("wizard"), "config.json"), "utf8"));
			expect(config.heuristics["detecao-tom"].severity).toBe("off"); // the cli type
		});

		it("the wizard does not ask what a flag already decided", async () => {
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			const wizard = vi.fn(async () => ({ projectType: "library", tools: ["windsurf"] }));
			const { init } = await loadInit(wizard);
			const dir = project("wizard-flag");
			await init(dir, { tool: "codex" });
			expect(wizard).toHaveBeenCalledWith(expect.objectContaining({ askTools: false, askType: true }));
			expect(adapterFilesIn(dir)).toEqual([...filesForTool("codex")].sort());
		});

		it("with both flags set there is nothing to ask", async () => {
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			const wizard = vi.fn();
			const { init } = await loadInit(wizard);
			const dir = project("wizard-none");
			await init(dir, { tool: "kiro", type: "mobile" });
			expect(wizard).not.toHaveBeenCalled();
		});

		it("the text prompts (--no-tui) take several tools too", async () => {
			Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
			const answers = ["library", "claude-code,windsurf"];
			vi.doMock("node:readline", () => ({
				createInterface: () => ({
					question: (_prompt: string, answer: (value: string) => void) => answer(answers.shift() ?? ""),
					close: () => {},
				}),
			}));
			const { init } = await loadInit();
			const dir = project("text-prompts");
			await init(dir, { noTui: false });
			expect(adapterFilesIn(dir)).toEqual([...new Set([...filesForTool("claude-code"), ...filesForTool("windsurf")])].sort());
		});
	});

	describe("AC5: --type changes only config.json", () => {
		it("the workflow and its stages are the same for every type", async () => {
			const { init } = await loadInit();
			const stagesByType: string[] = [];
			const heuristicsByType: string[] = [];
			for (const type of ["web-app", "library", "mobile"]) {
				const dir = project(`type-${type}`);
				await init(dir, { yes: true, type, adapters: false });
				const workflow = JSON.parse(readFileSync(join(workspaceDirOf(`type-${type}`), "workflow.json"), "utf8"));
				stagesByType.push(JSON.stringify({ stages: workflow.stages, template: workflow.template }));
				heuristicsByType.push(readFileSync(join(workspaceDirOf(`type-${type}`), "config.json"), "utf8"));
			}
			expect(new Set(stagesByType).size).toBe(1);
			expect(new Set(heuristicsByType).size).toBe(3);
		});
	});

	describe("AC6: the summary says what was generated and what to do next", () => {
		it("lists the files per tool and the next step", async () => {
			vi.stubEnv("CLAUDECODE", "1"); // an agent cannot publish: the next step is a human command
			const { init } = await loadInit();
			const dir = project("summary");
			await init(dir, { yes: true });
			const text = said();
			expect(text).toContain("AI tools:");
			expect(text).toContain("Claude Code");
			for (const file of filesForTool("claude-code")) expect(text).toContain(file);
			expect(text).toContain("Data dir:");
			expect(text).toContain("Pasta:");
			expect(text).toContain("letra flow workflow publish-initial");
		});
	});

	describe("AC7: a failed init leaves nothing behind and can be repeated", () => {
		it("undoes the workspace and the files it created, then succeeds on the next try", async () => {
			const dir = project("rollback");
			failAfterAdapters();
			let { init } = await loadInit();
			await init(dir, { yes: true, tool: "claude-code" });
			expect(process.exitCode).toBe(1);
			expect(existsSync(workspaceDirOf("rollback"))).toBe(false);
			expect(existsSync(join(dir, ".letra-link"))).toBe(false);
			expect(adapterFilesIn(dir)).toEqual([]);

			process.exitCode = undefined;
			output.length = 0;
			vi.doUnmock("../workflow-versions/service.js");
			({ init } = await loadInit());
			await init(dir, { yes: true, tool: "claude-code" });
			expect(process.exitCode).toBeUndefined();
			expect(said()).not.toContain("WORKSPACE_EXISTS");
			expect(existsSync(workspaceDirOf("rollback"))).toBe(true);
		});

		it("keeps the adapter files the project already had", async () => {
			const dir = project("rollback-keeps");
			writeFileSync(join(dir, "CLAUDE.md"), "# do usuario\n");
			failAfterAdapters();
			const { init } = await loadInit();
			await init(dir, { yes: true, tool: "claude-code" });
			expect(process.exitCode).toBe(1);
			expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toBe("# do usuario\n");
		});
	});

	describe("AC8: no trace of the previous behavior", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const read = (relative: string) => readFileSync(join(here, relative), "utf8");

		it("the init, the wizard, the CLI options and validate do not mention a catch-all tool or the editor settings", () => {
			const sources = {
				"init.ts": read("init.ts"),
				"init-tools.ts": read("init-tools.ts"),
				"init-wizard.tsx": read("../tui/init-wizard.tsx"),
				"index.ts": read("../index.ts"),
				"validate.ts": read("validate.ts"),
			};
			for (const [file, source] of Object.entries(sources)) {
				expect(source, `${file} still names a catch-all tool`).not.toMatch(/["'`]todos["'`]/);
				expect(source, `${file} still has the Todos option`).not.toContain("Todos (recomendado)");
				expect(source, `${file} still writes editor settings`).not.toContain("editor.formatOnSave");
				expect(source, `${file} still checks editor settings`).not.toContain("Settings do Editor");
			}
		});

		it("the init never writes the editor settings file, at all", async () => {
			const { init } = await loadInit();
			writeFileSync(join(project("nodeapp"), "package.json"), JSON.stringify({ name: "x" }));
			await init(join(tmpRoot, "nodeapp"), { yes: true, tool: "vscode" });
			expect(existsSync(join(tmpRoot, "nodeapp", ".vscode", "settings.json"))).toBe(false);
		});
	});
});
