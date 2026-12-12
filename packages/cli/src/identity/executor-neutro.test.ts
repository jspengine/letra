import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseSimpleYaml } from "../harness/parse.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { adversaryWorkspace, cleanupAdversaryWorkspaces } from "../test/adversary-workspace.js";
import { executorForClientName, executorForTool, preferredExecutorForTools } from "./executor-ids.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";
import { storedWorkflow } from "../test/stored-workflow.js";

// ITEM-105 (spec executor-neutro): the executor follows the tool, with no fixed default.

const AGENT_VARIABLES = ["AI_AGENT", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CURSOR_AGENT", "LETRA_EXECUTOR_ID"];
const SRC = join(__dirname, "..");
const STATE_FILE = ["work", "flow.json"].join("");

describe("the executor registry knows the three priority tools (AC1)", () => {
	it("has vscode-copilot, with the capabilities the flow needs", () => {
		const registry = parseSimpleYaml(readFileSync(join(SRC, "harness", "default", "v0.2.0", "executors", "registry.yaml"), "utf8")) as unknown as {
			executors: Array<{ id: string; capabilities: string[] }>;
			stageExecutorPreferences: Record<string, string[]>;
		};
		const ids = registry.executors.map((executor) => executor.id);
		expect(ids).toEqual(expect.arrayContaining(["claude-code", "cursor", "vscode-copilot", "codex", "opencode"]));
		expect(registry.executors.find((executor) => executor.id === "vscode-copilot")?.capabilities).toEqual(expect.arrayContaining(["code", "review", "design"]));
		for (const stage of ["design", "code", "review"]) expect(registry.stageExecutorPreferences[stage]).toContain("vscode-copilot");
	});

	it("maps the client names an MCP client sends to the executor ids", () => {
		expect(executorForClientName("claude-code")).toBe("claude-code");
		expect(executorForClientName("cursor")).toBe("cursor");
		expect(executorForClientName("vscode")).toBe("vscode-copilot");
		expect(executorForClientName("Visual Studio Code")).toBe("vscode-copilot");
		expect(executorForClientName("Visual Studio Code - Insiders")).toBe("vscode-copilot");
		expect(executorForClientName("something-new")).toBeUndefined();
		expect(executorForClientName(undefined)).toBeUndefined();
	});

	it("maps the tool ids of init to executor ids", () => {
		expect(executorForTool("vscode")).toBe("vscode-copilot");
		expect(executorForTool("cursor")).toBe("cursor");
		expect(executorForTool("windsurf")).toBeUndefined();
	});
});

describe("the preferred executor comes from the chosen tools (AC2)", () => {
	it("is the first tool that has an executor, and empty when there is none", () => {
		expect(preferredExecutorForTools(["cursor", "vscode"])).toBe("cursor");
		expect(preferredExecutorForTools(["windsurf", "vscode"])).toBe("vscode-copilot");
		expect(preferredExecutorForTools([])).toBeUndefined();
	});

	describe("through letra init", () => {
		let tmpRoot: string;
		let homeDir: string;

		beforeEach(() => {
			tmpRoot = mkdtempSync(join(tmpdir(), "letra-executor-neutro-"));
			useWorkspaceFixture(tmpRoot);
			homeDir = join(tmpRoot, "home");
			vi.spyOn(console, "log").mockImplementation(() => undefined);
			for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
		});
		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			vi.resetModules();
			vi.doUnmock("node:os");
			rmSync(tmpRoot, { recursive: true, force: true });
		});

		async function initWith(name: string, tool: string | undefined) {
			vi.resetModules();
			const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
			vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
			(await import("./presence.js")).setHumanPresenceConfirmerForTests(async () => null);
			const { init } = await import("../commands/init.js");
			const dir = join(tmpRoot, name);
			mkdirSync(dir, { recursive: true });
			await init(dir, { yes: true, ...(tool ? { tool } : {}) });
			const workspaceDir = join(homeDir, ".letra", "workspaces", name);
			return { dir, workspaceDir, state: storedWorkflow(workspaceDir) as { preferredExecutor?: string } };
		}

		it.each([
			["claude-code", "claude-code"],
			["cursor", "cursor"],
			["vscode", "vscode-copilot"],
		])("--tool %s records %s and the stages prefer it", async (tool, executor) => {
			const { state, dir } = await initWith(`by-${tool}`, tool);
			expect(state.preferredExecutor).toBe(executor);
			const stages = (await import("../flow-definition/resolve.js")).resolveActiveFlow(dir).flow?.stages ?? [];
			expect(stages.length).toBeGreaterThan(0);
			for (const stage of stages) expect(stage.preferredExecutor).toBe(executor);
		});

		it("with two tools the first decides, and with none the field stays empty", async () => {
			expect((await initWith("two", "vscode,cursor")).state.preferredExecutor).toBe("vscode-copilot");
			expect((await initWith("none", undefined)).state.preferredExecutor).toBeUndefined();
		});
	});
});

describe("no fixed default executor (AC3)", () => {
	it("the packaged flows declare no preferredExecutor", () => {
		const flows = join(SRC, "harness", "default", "v0.2.0", "flows");
		for (const file of readdirSync(flows).filter((name) => name.endsWith(".yaml"))) {
			expect(readFileSync(join(flows, file), "utf8"), file).not.toMatch(/preferredExecutor:/);
		}
	});

	it("no source file falls back to a literal executor id when a stage declares none", () => {
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) {
					if (name !== "node_modules") walk(path);
				} else if (/\.ts$/.test(name) && !/\.test\./.test(name)) {
					const text = readFileSync(path, "utf8");
					if (/preferredExecutor\s*(\?\?|\|\|)\s*["'`](codex|claude-code|opencode|cursor|vscode-copilot)["'`]/.test(text)) offenders.push(path);
				}
			}
		};
		walk(SRC);
		expect(offenders).toEqual([]);
	});
});

describe("the executor of each tool through the MCP server (AC4/AC5)", () => {
	beforeEach(() => {
		for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		cleanupAdversaryWorkspaces();
	});

	async function directionAs(clientName: string, root: string, calls = 1) {
		const server = createLetraMcpServer(root, { profile: "agent" });
		const client = new Client({ name: clientName, version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const answers: Array<Record<string, unknown>> = [];
		try {
			for (let index = 0; index < calls; index += 1) {
				const result = (await client.callTool({ name: "get_direction", arguments: { itemId: "ITEM-1" } })) as { content: Array<{ text?: string }> };
				answers.push(JSON.parse(result.content[0]?.text ?? "{}"));
			}
		} finally {
			await client.close();
			await server.close();
		}
		return answers;
	}

	it.each([
		["claude-code", "claude-code"],
		["cursor", "cursor"],
		["vscode", "vscode-copilot"],
		["Visual Studio Code", "vscode-copilot"],
	])("the client %s works as the executor %s", async (client, executor) => {
		const [direction] = await directionAs(client, adversaryWorkspace().root);
		expect(String(direction?.executor)).toMatch(new RegExp(`^${executor}:`));
		expect(JSON.stringify(direction?.warnings ?? [])).not.toContain("EXECUTOR_NOT_IN_REGISTRY");
	});

	it("an unknown client is accepted as <name>:<session>, with one notice and no repetition", async () => {
		const [first, second] = await directionAs("brand-new-tool", adversaryWorkspace().root, 2);
		expect(String(first?.executor)).toMatch(/^brand-new-tool:/);
		const notices = (answer: Record<string, unknown> | undefined) =>
			((answer?.warnings as Array<{ code: string }> | undefined) ?? []).filter((warning) => warning.code === "EXECUTOR_NOT_IN_REGISTRY");
		expect(notices(first)).toHaveLength(1);
		expect(notices(second)).toHaveLength(0);
	});
});
