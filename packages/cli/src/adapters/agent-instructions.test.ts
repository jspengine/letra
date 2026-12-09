/**
 * ITEM-27 (spec instrucoes-do-agente-em-todo-lugar): every agent receives the
 * same orientation, wherever it is loaded: through the MCP alone, in a session
 * opened in the data dir, and in each project location.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { syncNow } from "../commands/sync.js";
import { createBenchFixture } from "../bench/fixture.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import {
	BOOTSTRAP_STEPS,
	CLAUDE_IMPORT_LINE,
	DEFERRED_TOOLS_LINE,
	mcpServerInstructions,
	NO_STATE_FILES_LINE,
	stableBootstrapText,
} from "./agent-instructions.js";
import { appendCodexLiveContextInstructions, renderLetraHarnessSkill } from "./codex-bootstrap.js";
import { renderAdapterFiles, supportedAdapterTools } from "./generate.js";
import { ADAPTER_ARTIFACTS } from "./registry.js";
import { REFUSAL_RULE_LINES } from "./refusal-rule.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	clearWorkspaceCache();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	useWorkspaceFixture(dir);
	roots.push(dir);
	return dir;
}

/** A project linked (`.letra-link`) to an external data dir, as `letra init` creates it. */
function linkedWorkspace(tools: string[]): { project: string; data: string; workflow: string } {
	const data = tempDir("letra-instr-data-");
	const project = tempDir("letra-instr-project-");
	const workflow = JSON.stringify({
		version: "1.0",
		name: "Instr",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stages: [{ id: "code", name: "Code", order: 0 }],
		items: [],
		tools,
	});
	writeFileSync(join(fixtureDir(data), "workflow.json"), workflow);
	writeFileSync(join(project, ".letra-link"), `${data}\n`);
	return { project, data, workflow };
}

describe("AC1 — the MCP server sends the orientation", () => {
	it("tells the agent to start from get_direction, resume, load deferred tools, follow nextCommand and not read state files", async () => {
		const root = createBenchFixture();
		roots.push(root);
		const server = createLetraMcpServer(root, { profile: "agent" });
		const client = new Client({ name: "claude-code", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const instructions = client.getInstructions() ?? "";
			expect(instructions).toBe(mcpServerInstructions());
			expect(instructions).toContain("`get_direction`");
			expect(instructions).toContain("`letra resume`");
			expect(instructions).toContain("get_direction` and `get_active_spec`");
			expect(instructions).toContain("`nextCommand`");
			expect(instructions).toContain("`humanRequired: true`: stop and ask the human");
			expect(instructions).toContain("`workflow.json`");
			expect(instructions).toContain("Do not read Letra source code");
			// Small: it reaches every session.
			expect(instructions.length).toBeLessThan(1500);
		} finally {
			await client.close();
			await server.close();
		}
	});
});

describe("AC2 — the data dir gets the orientation", () => {
	it("letra sync writes CLAUDE.md (importing AGENTS.md) and AGENTS.md in the data dir, and no MCP config", async () => {
		const { project, data, workflow } = linkedWorkspace([]);
		const result = await syncNow(project);
		expect(result.ok).toBe(true);
		expect(result.filesUpdated).toEqual(expect.arrayContaining([join(data, "CLAUDE.md"), join(data, "AGENTS.md")]));
		expect(readFileSync(join(data, "CLAUDE.md"), "utf8")).toContain(CLAUDE_IMPORT_LINE);
		const agents = readFileSync(join(data, "AGENTS.md"), "utf8");
		for (const step of BOOTSTRAP_STEPS) expect(agents).toContain(step);
		expect(existsSync(join(data, ".mcp.json"))).toBe(false);
		expect(readFileSync(join(fixtureDir(data), "workflow.json"), "utf8")).toBe(workflow);
	});

	it("dry-run lists the data dir files and writes nothing; a second sync changes nothing", async () => {
		const { project, data } = linkedWorkspace([]);
		const dry = await syncNow(project, { dryRun: true });
		expect(dry.filesUpdated).toEqual(expect.arrayContaining([join(data, "CLAUDE.md"), join(data, "AGENTS.md")]));
		expect(existsSync(join(data, "CLAUDE.md"))).toBe(false);
		await syncNow(project);
		const again = await syncNow(project);
		expect(again.filesUpdated).toEqual([]);
	});

	it("never overwrites a human-authored file in the data dir and reports it", async () => {
		const { project, data } = linkedWorkspace([]);
		writeFileSync(join(data, "AGENTS.md"), "# Our own rules\n");
		const result = await syncNow(project);
		expect(readFileSync(join(data, "AGENTS.md"), "utf8")).toBe("# Our own rules\n");
		expect(result.warnings.some((warning) => warning.includes(join(data, "AGENTS.md")))).toBe(true);
	});
});

describe("AC3 — each location gets CLAUDE.md, AGENTS.md and .mcp.json", () => {
	it("with Claude Code configured, the project has all three and the MCP entry points to the server", async () => {
		const { project } = linkedWorkspace(["claude-code"]);
		const result = await syncNow(project);
		expect(result.ok).toBe(true);
		for (const file of ["CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(existsSync(join(project, file)), file).toBe(true);
		expect(readFileSync(join(project, "CLAUDE.md"), "utf8")).toContain(CLAUDE_IMPORT_LINE);
		expect(JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers.letra).toMatchObject({
			command: "letra",
			args: ["mcp", "serve", "--stdio"],
		});
	});

	it("keeps the user's other MCP servers in .mcp.json", async () => {
		const { project } = linkedWorkspace(["claude-code"]);
		writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x", args: [] } } }));
		await syncNow(project);
		const servers = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")).mcpServers;
		expect(Object.keys(servers).sort()).toEqual(["letra", "other"]);
	});
});

describe("AC5 — no dead reference", () => {
	const DEAD = /focus\.md|letra focus|primaryItemId|letra sitrep|context\.md|constitution\.md/i;

	it("no instruction, config or skill text names a removed or empty file", () => {
		const tools = supportedAdapterTools().map((tool) => tool.id);
		const files = renderAdapterFiles(tempDir("letra-instr-dead-"), tools, { source: "sync", quiet: true });
		for (const file of files) expect(file.content, file.path).not.toMatch(DEAD);
		expect(mcpServerInstructions()).not.toMatch(DEAD);
		expect(renderLetraHarnessSkill()).not.toMatch(DEAD);
		expect(stableBootstrapText()).not.toMatch(DEAD);
	});
});

describe("AC6 — one canonical text", () => {
	it("every instruction artifact carries the canonical bootstrap, or imports the file that does", () => {
		const tools = supportedAdapterTools().map((tool) => tool.id);
		const files = renderAdapterFiles(tempDir("letra-instr-canon-"), tools, { source: "sync", quiet: true });
		const instructions = files.filter((file) => ADAPTER_ARTIFACTS[file.artifactId as keyof typeof ADAPTER_ARTIFACTS]?.kind === "instructions");
		expect(instructions.length).toBeGreaterThanOrEqual(tools.length);
		for (const file of instructions) {
			if (file.artifactId === "claude-instructions") {
				expect(file.content, file.path).toContain(CLAUDE_IMPORT_LINE);
				expect(files.some((other) => other.path === "AGENTS.md"), "CLAUDE.md imports an AGENTS.md that is rendered with it").toBe(true);
				continue;
			}
			for (const step of BOOTSTRAP_STEPS) expect(file.content, `${file.path}: ${step.slice(0, 30)}`).toContain(step);
			expect(file.content, file.path).toContain(DEFERRED_TOOLS_LINE);
			expect(file.content, file.path).toContain(NO_STATE_FILES_LINE);
			for (const line of REFUSAL_RULE_LINES) expect(file.content, file.path).toContain(line);
		}
	});

	it("the MCP instructions reuse the same pieces", () => {
		const instructions = mcpServerInstructions();
		expect(instructions).toContain(NO_STATE_FILES_LINE);
		expect(instructions).toContain(REFUSAL_RULE_LINES.find((line) => line.includes("`humanRequired: true`")) ?? "missing");
	});
});

describe("AC7 — the cheap re-check is in every generator", () => {
	it("the bootstrap, the MCP instructions, the Codex note and the Codex skill all mention since", () => {
		expect(BOOTSTRAP_STEPS.some((step) => step.includes("--since") && step.includes("`unchanged`"))).toBe(true);
		expect(mcpServerInstructions()).toContain("`since`");
		expect(appendCodexLiveContextInstructions("x")).toContain("`since`");
		expect(renderLetraHarnessSkill()).toContain("`since`");
		const tools = supportedAdapterTools().map((tool) => tool.id);
		const files = renderAdapterFiles(tempDir("letra-instr-since-"), tools, { source: "sync", quiet: true });
		const instructions = files.filter((file) => ADAPTER_ARTIFACTS[file.artifactId as keyof typeof ADAPTER_ARTIFACTS]?.kind === "instructions" && file.artifactId !== "claude-instructions");
		for (const file of instructions) expect(file.content, file.path).toContain("--since");
	});
});

describe("the project directory is untouched when only the data dir is synced", () => {
	it("does not create files in a project with no configured tool", async () => {
		const { project } = linkedWorkspace([]);
		mkdirSync(join(project, "src"), { recursive: true });
		await syncNow(project);
		for (const file of ["CLAUDE.md", "AGENTS.md", ".mcp.json"]) expect(existsSync(join(project, file)), file).toBe(false);
	});
});
