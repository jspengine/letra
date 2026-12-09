/**
 * ITEM-138 AC3/AC5 (metade "raiz limpa"): with an isolated home, the real CLI, the hooks and the
 * MCP server leave `~/.letra` holding only `workspaces/`, and only `letra init` adds a workspace.
 * That includes running with the current folder being the home itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(here, "..", "index.ts");
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

let sandbox: string;
let home: string;
let project: string;

function env(): NodeJS.ProcessEnv {
	const base: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, LETRA_CEILING_DIRECTORIES: tmpdir() };
	delete base.LETRA_WORKSPACE;
	for (const marker of ["AI_AGENT", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CURSOR_AGENT"]) delete base[marker];
	return base;
}

function letra(args: string[], cwd: string, input?: string) {
	return spawnSync(process.execPath, ["--import", tsxLoader, cliEntry, ...args], {
		cwd,
		env: env(),
		input,
		encoding: "utf8",
		timeout: 90_000,
		windowsHide: true,
	});
}

function rootEntries(): string[] {
	const root = join(home, ".letra");
	return existsSync(root) ? readdirSync(root).sort() : [];
}

function workspaces(): string[] {
	const dir = join(home, ".letra", "workspaces");
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function mcpSession(cwd: string) {
	const messages = [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "raiz-limpa", version: "0" } } },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_direction", arguments: {} } },
	];
	return letra(["mcp", "serve", "--stdio"], cwd, `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`);
}

beforeAll(() => {
	sandbox = mkdtempSync(join(tmpdir(), "letra-raiz-limpa-"));
	home = join(sandbox, "home");
	project = join(sandbox, "projeto");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
});

afterAll(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

describe("a raiz de ~/.letra só tem workspaces/", () => {
	it("comandos fora de qualquer workspace não criam nada, nem rodando na própria home", () => {
		for (const cwd of [project, home]) {
			for (const args of [
				["direction", "--json"],
				["resume"],
				["sync"],
				["operation", "claim", "ITEM-1", "--capability", "write_code", "--expected-revision", "x", "--reason", "r", "--executor", "e"],
				["ac", "done", "AC1", "--item", "ITEM-1", "--expected-revision", "x", "--reason", "r", "--evidence", "commit:abc", "--executor", "e"],
				["operation", "handoff", "ITEM-1", "--to", "reviewer", "--summary", "s", "--expected-revision", "x", "--reason", "r", "--executor", "e"],
				["hook", "session-start"],
			]) {
				letra(args, cwd, JSON.stringify({ hook_event_name: "SessionStart", cwd }));
				expect(rootEntries(), `${args.join(" ")} em ${cwd}`).toEqual([]);
			}
			mcpSession(cwd);
			expect(rootEntries(), `mcp em ${cwd}`).toEqual([]);
		}
		expect(existsSync(join(project, ".letra"))).toBe(false);
		expect(readdirSync(project)).toEqual([]);
	}, 600_000);

	it("só o init cria o workspace; depois, todos os comandos deixam só workspaces/", () => {
		const init = letra(["init", "--yes", "--tool", "claude-code", "--workspace", "raiz-limpa"], project);
		expect(init.status, init.stderr + init.stdout).toBe(0);
		expect(rootEntries()).toEqual(["workspaces"]);
		expect(workspaces()).toEqual(["raiz-limpa"]);
		expect(existsSync(join(home, ".letra", "workspaces", "raiz-limpa", "harness"))).toBe(true);

		for (const cwd of [project, home]) {
			for (const args of [
				["sync"],
				["direction", "--json"],
				["resume"],
				["operation", "claim", "ITEM-1", "--capability", "write_code", "--expected-revision", "x", "--reason", "r", "--executor", "e"],
				["ac", "done", "AC1", "--item", "ITEM-1", "--expected-revision", "x", "--reason", "r", "--evidence", "commit:abc", "--executor", "e"],
				["operation", "handoff", "ITEM-1", "--to", "reviewer", "--summary", "s", "--expected-revision", "x", "--reason", "r", "--executor", "e"],
				["hook", "session-start"],
				["hook", "guard"],
			]) {
				letra(args, cwd, JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(cwd, "x") }, cwd }));
				expect(rootEntries(), `${args.join(" ")} em ${cwd}`).toEqual(["workspaces"]);
				expect(workspaces(), `${args.join(" ")} em ${cwd}`).toEqual(["raiz-limpa"]);
			}
			mcpSession(cwd);
			expect(rootEntries(), `mcp em ${cwd}`).toEqual(["workspaces"]);
			expect(workspaces()).toEqual(["raiz-limpa"]);
		}
	}, 900_000);
});
