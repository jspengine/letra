import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ADAPTER_REGISTRY } from "../adapters/registry.js";
import { toggleTool } from "../tui/init-wizard.js";
import {
	ADAPTER_IDS,
	PROJECT_TYPES,
	allAdapterFiles,
	checkInitFlags,
	defaultTools,
	detectProjectTools,
	filesForTool,
	parseToolList,
	resolveInitTools,
} from "./init-tools.js";

// ITEM-100 (spec init-conduzivel-por-agente): which tools `letra init` sets up.

describe("init tool flags", () => {
	it("knows the eight adapters of the registry, and no catch-all id", () => {
		expect([...ADAPTER_IDS].sort()).toEqual(Object.keys(ADAPTER_REGISTRY).sort());
		expect(ADAPTER_IDS).toHaveLength(8);
		expect(ADAPTER_IDS).not.toContain("all");
		expect(ADAPTER_IDS).not.toContain("todos");
	});

	it("parses one id, several ids and repeats", () => {
		expect(parseToolList("claude-code")).toEqual({ ok: true, tools: ["claude-code"] });
		expect(parseToolList("claude-code, opencode")).toEqual({ ok: true, tools: ["claude-code", "opencode"] });
		expect(parseToolList("opencode,opencode")).toEqual({ ok: true, tools: ["opencode"] });
	});

	it.each(["all", "todos", "nao-existe", "claude-code,nao-existe", ""])("refuses %j and lists the valid ids", (value) => {
		const parsed = parseToolList(value);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) for (const id of ADAPTER_IDS) expect(parsed.message).toContain(id);
	});

	it("refuses --no-adapters together with --tool", () => {
		const check = checkInitFlags({ tool: "claude-code", adapters: false });
		expect(check.ok).toBe(false);
	});

	it("accepts --no-adapters alone and --type with a valid value", () => {
		expect(checkInitFlags({ adapters: false })).toMatchObject({ ok: true, noAdapters: true });
		expect(checkInitFlags({ type: "library" })).toMatchObject({ ok: true, projectType: "library" });
	});

	it("refuses an invalid --type and lists the valid ones", () => {
		const check = checkInitFlags({ type: "desktop" });
		expect(check.ok).toBe(false);
		if (!check.ok) for (const type of PROJECT_TYPES) expect(check.message).toContain(type);
	});
});

describe("init default tools: the agent, then the project, then none", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "letra-init-tools-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("uses the agent the command runs in, when it has an adapter", () => {
		expect(defaultTools(root, { CLAUDECODE: "1" })).toEqual({ tools: ["claude-code"], source: "agent" });
		expect(defaultTools(root, { CODEX_SANDBOX: "seatbelt" })).toEqual({ tools: ["codex"], source: "agent" });
		expect(defaultTools(root, { CURSOR_AGENT: "1" })).toEqual({ tools: ["cursor"], source: "agent" });
		expect(defaultTools(root, { AI_AGENT: "opencode_1-2_agent" })).toEqual({ tools: ["opencode"], source: "agent" });
	});

	it("the agent wins over what the project already has", () => {
		writeFileSync(join(root, ".cursorrules"), "x");
		expect(defaultTools(root, { CLAUDECODE: "1" }).tools).toEqual(["claude-code"]);
	});

	it("falls back to the tools already in the project when the agent has no adapter", () => {
		writeFileSync(join(root, ".windsurfrules"), "x");
		mkdirSync(join(root, ".kiro", "steering"), { recursive: true });
		writeFileSync(join(root, ".kiro", "steering", "letra.md"), "x");
		const resolved = defaultTools(root, { AI_AGENT: "um-agente-sem-adaptador_1_agent" });
		expect(resolved.source).toBe("project");
		expect([...resolved.tools].sort()).toEqual(["kiro", "windsurf"]);
	});

	it("detects each adapter by its own marker file", () => {
		expect(detectProjectTools(root)).toEqual([]);
		mkdirSync(join(root, ".codex"), { recursive: true });
		writeFileSync(join(root, ".codex", "config.toml"), "x");
		expect(detectProjectTools(root)).toEqual(["codex"]);
	});

	it("is none when there is no agent and nothing in the project, never every tool", () => {
		const resolved = defaultTools(root, {});
		expect(resolved).toEqual({ tools: [], source: "none" });
	});

	it("a flag beats the defaults, and --no-adapters means none", () => {
		expect(resolveInitTools(root, { tools: ["opencode"], noAdapters: false }, { CLAUDECODE: "1" })).toEqual({
			tools: ["opencode"],
			source: "flag",
		});
		expect(resolveInitTools(root, { noAdapters: true }, { CLAUDECODE: "1" })).toEqual({ tools: [], source: "no-adapters" });
	});
});

describe("files per tool", () => {
	it("every adapter owns at least one file, and Claude Code also its session hooks", () => {
		for (const id of ADAPTER_IDS) expect(filesForTool(id).length).toBeGreaterThan(0);
		expect(filesForTool("claude-code")).toContain(".claude/settings.local.json");
		expect(filesForTool("claude-code")).toContain("CLAUDE.md");
	});

	it("allAdapterFiles is the union with no repeats", () => {
		const all = allAdapterFiles();
		expect(new Set(all).size).toBe(all.length);
		expect(all).toEqual(expect.arrayContaining(filesForTool("opencode")));
	});
});

describe("wizard tool selection", () => {
	it("toggles one tool at a time and keeps the registry order", () => {
		expect(toggleTool([], "opencode")).toEqual(["opencode"]);
		expect(toggleTool(["opencode"], "claude-code")).toEqual(["claude-code", "opencode"]);
		expect(toggleTool(["claude-code", "opencode"], "claude-code")).toEqual(["opencode"]);
		expect(toggleTool(["opencode"], "opencode")).toEqual([]);
	});
});
