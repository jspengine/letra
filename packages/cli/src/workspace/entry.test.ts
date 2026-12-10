import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateAdapters } from "../adapters/generate.js";
import { mergeMcpJsonConfig } from "../adapters/mcp-json-config.js";
import { sessionStartContext, workspaceLine } from "../hooks/session-start.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { ambiguityMessage, findAmbiguity, withWorkspace, withWorkspaceOf, workspaceContext } from "./entry.js";
import { addFolder } from "./folders.js";
import { initWorkspace } from "./index.js";
import { clearWorkspaceCache } from "./resolver.js";

const sandboxes: string[] = [];
const saved = { home: process.env.HOME, profile: process.env.USERPROFILE, env: process.env.LETRA_WORKSPACE, argv: [...process.argv] };

function sandbox(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "letra-137a-")));
	sandboxes.push(dir);
	return dir;
}
function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
}
function repo(name = "app"): string {
	const dir = join(sandbox(), name);
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	writeFileSync(join(dir, "a.txt"), "a");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return realpathSync(dir);
}

let home: string;
beforeEach(() => {
	home = sandbox();
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	delete process.env.LETRA_WORKSPACE;
	clearWorkspaceCache();
});
afterEach(() => {
	process.env.HOME = saved.home;
	process.env.USERPROFILE = saved.profile;
	if (saved.env === undefined) delete process.env.LETRA_WORKSPACE;
	else process.env.LETRA_WORKSPACE = saved.env;
	process.argv = [...saved.argv];
	clearWorkspaceCache();
	for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("130.2 AC3 — a pasta sugere o workspace", () => {
	it("uma pasta registrada em um workspace resolve como suggested", () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		const ctx = workspaceContext(r);
		expect(ctx).toEqual({ id: info.id, path: join(home, ".letra", "workspaces", "demo"), resolution: "suggested" });
	});

	it("um worktree do repositório registrado resolve o mesmo workspace", () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		const wt = join(sandbox(), "wt");
		git(r, "worktree", "add", "-q", wt, "-b", "feature");
		const ctx = workspaceContext(realpathSync(wt));
		expect(ctx.id).toBe(info.id);
		expect(ctx.resolution).toBe("suggested");
		expect(existsSync(join(wt, ".letra-link"))).toBe(false);
	});

	it("--workspace e LETRA_WORKSPACE vencem a sugestão e são explicit", () => {
		initWorkspace("Alfa");
		const { info } = initWorkspace("Beta");
		const r = repo();
		addFolder("alfa", r);
		process.env.LETRA_WORKSPACE = "beta";
		clearWorkspaceCache();
		expect(workspaceContext(r)).toMatchObject({ id: info.id, resolution: "explicit" });
		delete process.env.LETRA_WORKSPACE;
		process.argv = [...saved.argv, "--workspace", "beta"];
		clearWorkspaceCache();
		expect(workspaceContext(r)).toMatchObject({ id: info.id, resolution: "explicit" });
	});

	it("uma pasta em vários workspaces é ambígua e a mensagem lista as opções", () => {
		initWorkspace("Alfa");
		initWorkspace("Beta");
		const r = repo();
		addFolder("alfa", r);
		addFolder("beta", r);
		const found = findAmbiguity(r, {}, []);
		expect(found?.options.map((o) => o.name)).toEqual(["alfa", "beta"]);
		expect(ambiguityMessage(found!)).toMatch(/WORKSPACE_AMBIGUOUS[\s\S]*alfa[\s\S]*beta[\s\S]*--workspace/);
		expect(findAmbiguity(r, { LETRA_WORKSPACE: "alfa" }, [])).toBeNull();
		expect(findAmbiguity(r, {}, ["--workspace", "alfa"])).toBeNull();
		expect(findAmbiguity(sandbox(), {}, [])).toBeNull();
	});

	it("a CLI recusa uma pasta ambígua com código 1 e sem gravar nada", () => {
		initWorkspace("Alfa");
		initWorkspace("Beta");
		const r = repo();
		addFolder("alfa", r);
		addFolder("beta", r);
		const before = readdirSync(r, { recursive: true }).map(String).filter((p) => !p.startsWith(".git")).sort();
		const entry = resolve(__dirname, "..", "index.ts");
		const run = spawnSync("npx", ["tsx", entry, "resume"], { cwd: r, encoding: "utf-8", shell: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("WORKSPACE_AMBIGUOUS");
		expect(readdirSync(r, { recursive: true }).map(String).filter((p) => !p.startsWith(".git")).sort()).toEqual(before);
	}, 30000);
});

describe("130.2 AC6 — workspace em toda resposta", () => {
	it("withWorkspace acrescenta id, path e resolution e preserva um diagnóstico existente", () => {
		const ctx = { id: "ws_1", path: "/x", resolution: "explicit" as const };
		expect(withWorkspace({ a: 1 }, ctx)).toEqual({ a: 1, workspace: ctx });
		expect(withWorkspace({ workspace: { code: "X" } }, ctx)).toEqual({ workspace: { code: "X", ...ctx } });
		expect(withWorkspace([1], ctx)).toEqual([1]);
		expect(withWorkspace("texto", ctx)).toBe("texto");
	});

	it("withWorkspaceOf usa o workspace da pasta", () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		expect(withWorkspaceOf({ ok: true }, r)).toEqual({ ok: true, workspace: { id: info.id, path: join(home, ".letra", "workspaces", "demo"), resolution: "suggested" } });
	});

	it("as respostas do MCP trazem workspace, suggested pela pasta e explicit com --workspace", async () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		for (const [argv, resolution] of [[[...saved.argv], "suggested"], [[...saved.argv, "--workspace", "demo"], "explicit"]] as const) {
			process.argv = [...argv];
			clearWorkspaceCache();
			const server = createLetraMcpServer(r);
			const client = new Client({ name: "test", version: "1.0.0" });
			const [a, b] = InMemoryTransport.createLinkedPair();
			await Promise.all([server.connect(a), client.connect(b)]);
			try {
				for (const name of ["get_active_spec", "get_health"]) {
					const result = (await client.callTool({ name, arguments: {} })) as { content: Array<{ text: string }> };
					const payload = JSON.parse(result.content[0].text);
					expect(payload.workspace).toEqual({ id: info.id, path: join(home, ".letra", "workspaces", "demo"), resolution });
				}
			} finally {
				await client.close();
				await server.close();
			}
		}
	});
});

describe("130.2 AC2 — .mcp.json com --workspace", () => {
	it("a entrada nova leva --workspace <id> e a antiga é atualizada", () => {
		const fresh = JSON.parse(mergeMcpJsonConfig("", "mcpServers", ".mcp.json", "ws_abc"));
		expect(fresh.mcpServers.letra.args).toEqual(["mcp", "serve", "--stdio", "--workspace", "ws_abc"]);
		const old = JSON.stringify({ mcpServers: { letra: { command: "letra", args: ["mcp", "serve", "--stdio"] }, outro: { command: "x" } } });
		const updated = JSON.parse(mergeMcpJsonConfig(old, "mcpServers", ".mcp.json", "ws_abc"));
		expect(updated.mcpServers.letra.args).toContain("ws_abc");
		expect(updated.mcpServers.outro).toEqual({ command: "x" });
		expect(JSON.parse(mergeMcpJsonConfig("", "mcpServers", ".mcp.json")).mcpServers.letra.args).toEqual(["mcp", "serve", "--stdio"]);
	});

	it("o adaptador grava o id do workspace na pasta registrada", () => {
		const { info, workspaceDir } = initWorkspace("Demo");
		const r = repo();
		// ITEM-139: the write gate only writes in folders the workspace registers.
		addFolder("demo", r);
		generateAdapters(r, ["claude-code"], { source: "sync", quiet: true, workspaceDir, contentRoot: workspaceDir });
		const mcp = JSON.parse(require("node:fs").readFileSync(join(r, ".mcp.json"), "utf-8"));
		expect(mcp.mcpServers.letra.args).toEqual(["mcp", "serve", "--stdio", "--workspace", info.id]);
	});
});

describe("130.2 AC7 — hook session-start", () => {
	it("informa id, caminho e resolution", () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		const line = workspaceLine(r);
		expect(line).toContain(info.id);
		expect(line).toContain(join(home, ".letra", "workspaces", "demo"));
		expect(line).toContain("resolution: suggested");
	});

	it("pasta em vários workspaces lista as opções; o contexto começa pela linha do workspace", async () => {
		initWorkspace("Alfa");
		initWorkspace("Beta");
		const r = repo();
		addFolder("alfa", r);
		addFolder("beta", r);
		expect(workspaceLine(r)).toMatch(/indefinido[\s\S]*alfa[\s\S]*beta/);
		expect((await sessionStartContext(r)).startsWith("Workspace:")).toBe(true);
	});
});
