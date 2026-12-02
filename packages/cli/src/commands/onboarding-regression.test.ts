import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ITEM-108 (spec regressao-onboarding): the whole onboarding path, once per priority tool.
// Each step stands on a different item: 101 (skeleton), 102 (preview and refusal), 105 (executor),
// 106/107 (skill), so a regression in any of them breaks a scenario here.

const AGENT_VARIABLES = ["AI_AGENT", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CURSOR_AGENT", "LETRA_EXECUTOR_ID"];

const TOOLS = [
	{ tool: "claude-code", client: "claude-code", executor: "claude-code", skill: ".claude/skills/letra-onboard/SKILL.md" },
	{ tool: "cursor", client: "cursor", executor: "cursor", skill: ".cursor/commands/letra-onboard.md" },
	{ tool: "vscode", client: "vscode", executor: "vscode-copilot", skill: ".github/skills/letra-onboard/SKILL.md" },
] as const;

describe("onboarding, from init to a valid direction (ITEM-108)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let output: string[];
	let previousCwd: string;
	let previousExitCode: typeof process.exitCode;

	async function modules() {
		vi.resetModules();
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		const presence = await import("../identity/presence.js");
		const versions = await import("../workflow-versions/service.js");
		const flow = (await import("./flow.js")).default;
		const onboard = (await import("./onboard.js")).default;
		const { init } = await import("./init.js");
		return { presence, versions, flow, onboard, init };
	}

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "letra-onboarding-regression-"));
		homeDir = join(tmpRoot, "home");
		output = [];
		previousCwd = process.cwd();
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
	});

	afterEach(() => {
		process.chdir(previousCwd);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	const said = () => output.join("\n");

	describe.each(TOOLS)("$tool", ({ tool, client, executor, skill }) => {
		it("init, skill, preview, signed publication and a valid direction", async () => {
			const m = await modules();
			// An agent ran init: no human is present, so nothing is published yet.
			m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
			const dir = join(tmpRoot, `proj-${tool}`);
			mkdirSync(dir, { recursive: true });
			await m.init(dir, { yes: true, tool });
			expect(process.exitCode, said()).toBeUndefined();
			// 101: governance starts as skeleton and the summary says what to fill.
			expect(said()).toMatch(/Preencher:.*constitution\.md/);
			// 107: init offers the skill, it does not install it.
			expect(said()).toContain(`letra onboard --install-skill ${tool}`);
			expect(existsSync(join(dir, skill))).toBe(false);
			process.chdir(dir);
			const workspaceDir = readFileSync(join(dir, ".letra-link"), "utf8").trim();
			expect(m.versions.listWorkflowDefinitions(workspaceDir).some((definition) => definition.activeVersionId)).toBe(false);

			// 106/107: the skill is installed where the tool reads it.
			output.length = 0;
			await m.onboard().parseAsync(["--install-skill", tool], { from: "user" });
			expect(existsSync(join(dir, skill)), said()).toBe(true);
			expect(readFileSync(join(dir, skill), "utf8")).toContain("letra flow workflow publish-initial --preview");

			// 102: any actor can preview what the human will sign, and it names the executor of the tool (105).
			output.length = 0;
			vi.stubEnv("CLAUDECODE", "1");
			await m.flow().parseAsync(["workflow", "publish-initial", "--preview"], { from: "user" });
			vi.stubEnv("CLAUDECODE", "");
			expect(said()).toContain("Prévia da publicação");
			expect(said()).toContain(`executor: ${executor}`);
			expect(m.versions.listWorkflowDefinitions(workspaceDir).some((definition) => definition.activeVersionId)).toBe(false);

			// The human publishes at their own terminal.
			output.length = 0;
			m.presence.setHumanPresenceConfirmerForTests(async () => null);
			await m.flow().parseAsync(["workflow", "publish-initial"], { from: "user" });
			expect(process.exitCode, said()).toBeUndefined();
			expect(m.versions.listWorkflowDefinitions(workspaceDir).some((definition) => definition.activeVersionId)).toBe(true);

			// The first item, and the direction the tool's client reads.
			const { backlogAdd } = await import("./flow-backlog.js");
			await backlogAdd(dir, "Primeiro trabalho");
			const { createLetraMcpServer } = await import("../mcp/server.js");
			const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
			const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
			const server = createLetraMcpServer(dir, { profile: "agent" });
			const mcp = new Client({ name: client, version: "1.0.0" });
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			await mcp.connect(clientTransport);
			try {
				const result = (await mcp.callTool({ name: "get_direction", arguments: { itemId: "ITEM-1" } })) as { content: Array<{ text?: string }> };
				const direction = JSON.parse(result.content[0]?.text ?? "{}") as { revision?: string; executor?: string; item?: { id?: string } };
				expect(direction.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
				expect(direction.item?.id).toBe("ITEM-1");
				expect(direction.executor).toMatch(new RegExp(`^${executor}:`));
			} finally {
				await mcp.close();
				await server.close();
			}
		});
	});

	it("vscode (Copilot has no agent marker): publication without an interactive terminal is refused as NO_INTERACTIVE_TERMINAL", async () => {
		const m = await modules();
		m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
		const dir = join(tmpRoot, "proj-copilot");
		mkdirSync(dir, { recursive: true });
		await m.init(dir, { yes: true, tool: "vscode" });
		process.chdir(dir);
		output.length = 0;
		process.exitCode = undefined;
		await m.flow().parseAsync(["workflow", "publish-initial"], { from: "user" });
		const text = said();
		const refusal = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "NO_INTERACTIVE_TERMINAL", humanRequired: true, nextCommand: "letra flow workflow publish-initial" });
		expect(process.exitCode).toBe(1);
		const workspaceDir = readFileSync(join(dir, ".letra-link"), "utf8").trim();
		expect(m.versions.listWorkflowDefinitions(workspaceDir).some((definition) => definition.activeVersionId)).toBe(false);
	});
});
