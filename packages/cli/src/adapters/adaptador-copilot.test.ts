import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateAdapters, renderAdapterFiles } from "./generate.js";
import { retireLegacyVscodeMcp } from "./mcp-json-config.js";
import { regenerateLocationAdapters } from "./regenerate.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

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
