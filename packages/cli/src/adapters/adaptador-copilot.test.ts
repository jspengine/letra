import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateAdapters, renderAdapterFiles } from "./generate.js";
import { retireLegacyVscodeMcp } from "./mcp-json-config.js";
import { regenerateLocationAdapters } from "./regenerate.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";
import { WriteOutsideWorkspaceError } from "../write-gate/index.js";

// ITEM-128 (spec adaptador-copilot): the Copilot harness reads the project MCP config at `.mcp.json`.

const LETRA_ENTRY = { command: "letra", args: ["mcp", "serve", "--stdio"] };
const LETRA_STDIO = { type: "stdio", ...LETRA_ENTRY };

describe("the Copilot adapter writes the MCP config where the Copilot harness reads it (ITEM-128)", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "letra-copilot-adapter-"));
		useWorkspaceFixture(root);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
	const generate = (tools: string[]) => generateAdapters(root, tools, { source: "sync", quiet: true });

	it("AC1: .mcp.json with mcpServers.letra (stdio, command, args), and no .vscode/mcp.json", () => {
		generate(["vscode"]);
		expect(json(".mcp.json")).toEqual({ mcpServers: { letra: LETRA_STDIO } });
		expect(existsSync(join(root, ".vscode", "mcp.json"))).toBe(false);
	});

	it("AC2: one shared entry for Claude Code and Copilot, in either order, and the user's entries stay", () => {
		writeFileSync(join(root, ".mcp.json"), `${JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } })}\n`);
		generate(["claude-code", "vscode"]);
		const both = json(".mcp.json");
		expect(Object.keys(both.mcpServers).sort()).toEqual(["github", "letra"]);
		expect(both.mcpServers.github).toEqual({ command: "gh-mcp" });
		expect(both.mcpServers.letra).toEqual(LETRA_STDIO);
		const reversed = renderAdapterFiles(root, ["vscode", "claude-code"], { source: "sync", quiet: true }).filter((file) => file.path === ".mcp.json");
		expect(reversed).toHaveLength(1);
		expect(JSON.parse(reversed[0]?.content ?? "{}").mcpServers.letra).toEqual(LETRA_STDIO);
	});

	it("AC2/AC6: Claude Code alone keeps its entry without a type", () => {
		generate(["claude-code"]);
		expect(json(".mcp.json")).toEqual({ mcpServers: { letra: LETRA_ENTRY } });
	});

	describe("AC3: the old .vscode/mcp.json loses Letra's entry on sync", () => {
		const legacy = (extra: object = {}) => `${JSON.stringify({ servers: { letra: LETRA_STDIO }, ...extra }, null, 2)}\n`;
		const write = (text: string) => {
			mkdirSync(join(root, ".vscode"), { recursive: true });
			writeFileSync(join(root, ".vscode", "mcp.json"), text);
		};

		it("deletes the file when nothing else is in it", () => {
			write(legacy());
			generate(["vscode"]);
			expect(existsSync(join(root, ".vscode", "mcp.json"))).toBe(false);
		});

		it("keeps the person's servers and inputs", () => {
			write(legacy({ inputs: [{ id: "token", type: "promptString" }] }));
			generate(["vscode"]);
			expect(json(".vscode/mcp.json")).toEqual({ inputs: [{ id: "token", type: "promptString" }] });
			write(`${JSON.stringify({ servers: { letra: LETRA_STDIO, mine: { command: "mine" } } })}\n`);
			generate(["vscode"]);
			expect(json(".vscode/mcp.json")).toEqual({ servers: { mine: { command: "mine" } } });
		});

		it("leaves a letra entry it does not own, and a file it cannot read as JSON", () => {
			const custom = `${JSON.stringify({ servers: { letra: { command: "cmd", args: ["/c", "letra"] } } })}\n`;
			write(custom);
			generate(["vscode"]);
			expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(custom);
			expect(retireLegacyVscodeMcp("// not json")).toEqual({ action: "keep" });
		});

		it("also happens through the sync regeneration of a location", () => {
			write(legacy());
			regenerateLocationAdapters(root, { tools: ["vscode"], source: "sync" });
			expect(existsSync(join(root, ".vscode", "mcp.json"))).toBe(false);
			expect(json(".mcp.json").mcpServers.letra).toEqual(LETRA_STDIO);
		});

		// ITEM-139 AC4 (AC8 of ITEM-128): Letra's entry leaves .vscode/mcp.json only after
		// .mcp.json was written and verified; otherwise Copilot would be left without Letra.
		it("keeps .vscode/mcp.json as it was when .mcp.json cannot be merged", () => {
			const before = legacy();
			write(before);
			writeFileSync(join(root, ".mcp.json"), "// not json");
			generate(["vscode"]);
			expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(before);
			regenerateLocationAdapters(root, { tools: ["vscode"], source: "sync" });
			expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(before);
		});

		it("keeps .vscode/mcp.json as it was when writing .mcp.json fails", () => {
			const before = legacy();
			write(before);
			// A folder where .mcp.json should be: the write fails at the rename.
			mkdirSync(join(root, ".mcp.json", "blocker"), { recursive: true });
			expect(() => generate(["vscode"])).toThrow();
			expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(before);
			expect(() => regenerateLocationAdapters(root, { tools: ["vscode"], source: "sync" })).toThrow();
			expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(before);
		});

		it("keeps .vscode/mcp.json as it was when .mcp.json points outside the workspace", () => {
			const before = legacy();
			write(before);
			const outside = mkdtempSync(join(tmpdir(), "letra-copilot-outside-"));
			try {
				symlinkSync(outside, join(root, ".github"), "junction");
				expect(() => generate(["vscode"])).toThrow(WriteOutsideWorkspaceError);
				expect(readFileSync(join(root, ".vscode", "mcp.json"), "utf8")).toBe(before);
				expect(existsSync(join(root, ".mcp.json"))).toBe(false);
				expect(existsSync(join(outside, "copilot-instructions.md"))).toBe(false);
			} finally {
				rmSync(outside, { recursive: true, force: true });
			}
		});

		it("does nothing for a project that does not use Copilot", () => {
			write(legacy());
			generate(["cursor"]);
			expect(existsSync(join(root, ".vscode", "mcp.json"))).toBe(true);
		});
	});

	it("AC4/AC5: the instructions stay in .github/copilot-instructions.md and no prompt files appear", () => {
		generate(["vscode"]);
		expect(readFileSync(join(root, ".github", "copilot-instructions.md"), "utf8")).toContain("# Letra Agent Bootstrap");
		expect(existsSync(join(root, ".github", "prompts"))).toBe(false);
	});

	it("AC6: generating twice yields the same files, and Cursor is unchanged", () => {
		generate(["vscode", "cursor"]);
		const first = [".mcp.json", ".cursor/mcp.json", ".github/copilot-instructions.md"].map((path) => readFileSync(join(root, path), "utf8"));
		generate(["vscode", "cursor"]);
		expect([".mcp.json", ".cursor/mcp.json", ".github/copilot-instructions.md"].map((path) => readFileSync(join(root, path), "utf8"))).toEqual(first);
		expect(json(".cursor/mcp.json")).toEqual({ mcpServers: { letra: LETRA_ENTRY } });
	});
});
