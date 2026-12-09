import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OpenError, openWorkspace, planOpen } from "../commands/open.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { addFolder } from "./folders.js";
import { initWorkspace } from "./index.js";
import { clearWorkspaceCache, resolveWorkspaceRoot, selectWorkspaceForProcess } from "./resolver.js";

const sandboxes: string[] = [];
const saved = { home: process.env.HOME, profile: process.env.USERPROFILE, env: process.env.LETRA_WORKSPACE, argv: [...process.argv] };

function sandbox(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "letra-137b-")));
	sandboxes.push(dir);
	return dir;
}
function repo(name = "app"): string {
	const dir = join(sandbox(), name);
	mkdirSync(dir, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, stdio: "ignore" });
	git("init", "-q");
	writeFileSync(join(dir, "a.txt"), "a");
	git("add", ".");
	git("commit", "-q", "-m", "init");
	return realpathSync(dir);
}

let home: string;
beforeEach(() => {
	home = sandbox();
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	delete process.env.LETRA_WORKSPACE;
	selectWorkspaceForProcess(null);
});
afterEach(() => {
	selectWorkspaceForProcess(null);
	process.env.HOME = saved.home;
	process.env.USERPROFILE = saved.profile;
	if (saved.env === undefined) delete process.env.LETRA_WORKSPACE;
	else process.env.LETRA_WORKSPACE = saved.env;
	process.argv = [...saved.argv];
	clearWorkspaceCache();
	for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Call = (name: string, args?: Record<string, unknown>) => Promise<any>;
async function withServer(cwd: string, run: (call: Call, client: Client) => Promise<void>): Promise<void> {
	const server = createLetraMcpServer(cwd);
	const client = new Client({ name: "test", version: "1.0.0" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(a), client.connect(b)]);
	try {
		await run(async (name, args = {}) => JSON.parse(((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0].text), client);
	} finally {
		await client.close();
		await server.close();
	}
}

function ambiguousSetup() {
	const alfa = initWorkspace("Alfa");
	const beta = initWorkspace("Beta");
	const r = repo();
	addFolder("alfa", r);
	addFolder("beta", r);
	return { alfa, beta, r };
}

describe("130.2 AC3/AC4 — MCP sem workspace resolvido", () => {
	it("pasta em vários workspaces: as ferramentas pedem select_workspace e nada é gravado", async () => {
		const { r } = ambiguousSetup();
		const before = readdirSync(home, { recursive: true }).map(String).sort();
		await withServer(r, async (call) => {
			for (const [name, args] of [["get_direction", {}], ["get_active_spec", {}], ["claim", { itemId: "ITEM-1", executorId: "x", capability: "y", expectedRevision: `sha256:${"0".repeat(64)}`, reason: "r" }]] as const) {
				const answer = await call(name, args);
				expect(answer).toMatchObject({ outcome: "rejected", reasonCode: "WORKSPACE_REQUIRED", workspace: { id: null, path: null, resolution: null } });
				expect(answer.options.map((o: { name: string }) => o.name)).toEqual(["alfa", "beta"]);
				expect(answer.nextCommand).toContain("select_workspace");
			}
		});
		expect(readdirSync(home, { recursive: true }).map(String).sort()).toEqual(before);
	});

	it("sem nenhum workspace para a pasta, o MCP também espera a escolha e lista todos", async () => {
		initWorkspace("Alfa");
		await withServer(sandbox(), async (call) => {
			const answer = await call("get_direction");
			expect(answer.reasonCode).toBe("WORKSPACE_REQUIRED");
			expect(answer.options.map((o: { name: string }) => o.name)).toEqual(["alfa"]);
		});
	});

	it("list_workspaces funciona antes da escolha e mostra as pastas", async () => {
		const { alfa, r } = ambiguousSetup();
		await withServer(r, async (call) => {
			const answer = await call("list_workspaces");
			expect(answer.workspaces.map((w: { id: string }) => w.id)).toContain(alfa.info.id);
			expect(answer.workspaces[0].folders[0].path).toBe(r);
			expect(answer.current).toEqual({ id: null, path: null, resolution: null });
		});
	});

	it("depois de select_workspace toda resposta é selected, e dá para trocar de workspace na mesma sessão", async () => {
		const { alfa, beta, r } = ambiguousSetup();
		await withServer(r, async (call) => {
			expect((await call("select_workspace", { workspace: "alfa" }))).toMatchObject({ outcome: "accepted", reasonCode: "WORKSPACE_SELECTED", workspace: { id: alfa.info.id, resolution: "selected" } });
			const first = await call("get_active_spec");
			expect(first.workspace).toEqual({ id: alfa.info.id, path: join(home, ".letra", "workspaces", "alfa"), resolution: "selected" });
			expect((await call("select_workspace", { workspace: beta.info.id })).workspace.id).toBe(beta.info.id);
			const second = await call("get_active_spec");
			expect(second.workspace).toEqual({ id: beta.info.id, path: join(home, ".letra", "workspaces", "beta"), resolution: "selected" });
			expect((await call("list_workspaces")).current.resolution).toBe("selected");
		});
	});

	it("workspace inexistente é recusado com as opções", async () => {
		const { r } = ambiguousSetup();
		await withServer(r, async (call) => {
			const answer = await call("select_workspace", { workspace: "nada" });
			expect(answer).toMatchObject({ outcome: "rejected", reasonCode: "WORKSPACE_NOT_FOUND" });
			expect(answer.options).toHaveLength(2);
			expect((await call("get_direction")).reasonCode).toBe("WORKSPACE_REQUIRED");
		});
	});

	it("um servidor subido com --workspace já tem workspace e select_workspace o troca", async () => {
		const { alfa, beta, r } = ambiguousSetup();
		process.argv = [...saved.argv, "--workspace", "alfa"];
		clearWorkspaceCache();
		await withServer(r, async (call) => {
			expect((await call("get_active_spec")).workspace).toMatchObject({ id: alfa.info.id, resolution: "explicit" });
			await call("select_workspace", { workspace: "beta" });
			expect((await call("get_active_spec")).workspace).toMatchObject({ id: beta.info.id, resolution: "selected" });
		});
	});

	it("os recursos também pedem a escolha", async () => {
		const { r } = ambiguousSetup();
		await withServer(r, async (_call, client) => {
			const result = await client.readResource({ uri: "letra://direction" });
			expect(JSON.parse(String((result.contents[0] as { text: string }).text))).toMatchObject({ reasonCode: "WORKSPACE_REQUIRED" });
		});
	});
});

describe("130.2 AC5 — cache por workspace, não por cwd", () => {
	it("a mesma pasta resolve workspaces diferentes conforme a escolha do processo", () => {
		const { r } = ambiguousSetup();
		selectWorkspaceForProcess("alfa");
		expect(resolveWorkspaceRoot(r)).toMatchObject({ type: "selected", workspaceDir: join(home, ".letra", "workspaces", "alfa") });
		selectWorkspaceForProcess("beta");
		expect(resolveWorkspaceRoot(r).workspaceDir).toBe(join(home, ".letra", "workspaces", "beta"));
		selectWorkspaceForProcess(null);
		expect(resolveWorkspaceRoot(r).type).not.toBe("selected");
	});
});

describe("130.2 AC1 — letra open", () => {
	it("planeja o agente do --tool na pasta do workspace, com LETRA_WORKSPACE e resolution explicit", () => {
		const { info } = initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		const plan = planOpen("demo", { tool: "claude-code" });
		expect(plan).toMatchObject({ command: "claude", cwd: r, env: { LETRA_WORKSPACE: "demo" }, workspace: { id: info.id, resolution: "explicit" } });
		expect(planOpen(info.id, { tool: "codex" }).command).toBe("codex");
	});

	it("usa o agent do workspace.json e o --tool troca; --folder escolhe a pasta", () => {
		initWorkspace("Demo");
		const a = repo("a");
		const b = repo("b");
		addFolder("demo", a);
		addFolder("demo", b);
		const file = join(home, ".letra", "workspaces", "demo", "workspace.json");
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf-8")), agent: "codex" }));
		expect(planOpen("demo").command).toBe("codex");
		expect(planOpen("demo", { tool: "claude-code" }).command).toBe("claude");
		expect(planOpen("demo", { folder: "b" }).cwd).toBe(b);
		expect(planOpen("demo").cwd).toBe(a);
	});

	it("recusa com código e mensagem que ensina: workspace, agente e pasta", () => {
		initWorkspace("Demo");
		const code = (fn: () => unknown) => {
			try {
				fn();
			} catch (error) {
				return (error as OpenError).code;
			}
		};
		expect(code(() => planOpen("nada", { tool: "codex" }))).toBe("WORKSPACE_NOT_FOUND");
		expect(code(() => planOpen("demo"))).toBe("AGENT_REQUIRED");
		expect(code(() => planOpen("demo", { tool: "vim" }))).toBe("AGENT_UNSUPPORTED");
		expect(code(() => planOpen("demo", { tool: "codex", folder: "x" }))).toBe("FOLDER_NOT_FOUND");
	});

	it("openWorkspace inicia o agente com o plano e devolve o código de saída", () => {
		initWorkspace("Demo");
		const r = repo();
		addFolder("demo", r);
		const seen: unknown[] = [];
		const code = openWorkspace("demo", { tool: "codex" }, (plan) => (seen.push(plan), 7));
		expect(code).toBe(7);
		expect(seen[0]).toMatchObject({ command: "codex", cwd: r, env: { LETRA_WORKSPACE: "demo" } });
	});
});
