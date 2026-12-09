import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findWorkspacesForFolder } from "./find.js";
import { addFolder, removeFolder } from "./folders.js";
import { initWorkspace } from "./index.js";
import { parseWorkspaceFile, WorkspaceFileError } from "./schema.js";

const sandboxes: string[] = [];
const saved = { home: process.env.HOME, profile: process.env.USERPROFILE };

function sandbox(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "letra-130-1-")));
	sandboxes.push(dir);
	return dir;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });
}

function repo(parent: string, name: string, remote?: string): string {
	const dir = join(parent, name);
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q");
	writeFileSync(join(dir, "a.txt"), "a");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	if (remote) git(dir, "remote", "add", "origin", remote);
	return realpathSync(dir);
}

function tree(dir: string): string[] {
	return readdirSync(dir, { recursive: true }).map(String).filter((p) => !p.startsWith(".git")).sort();
}

let home: string;
beforeEach(() => {
	home = sandbox();
	process.env.HOME = home;
	process.env.USERPROFILE = home;
});
afterEach(() => {
	process.env.HOME = saved.home;
	process.env.USERPROFILE = saved.profile;
	for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const wsFile = (name: string) => join(home, ".letra", "workspaces", name, "workspace.json");

describe("130.1 AC1 — init grava folders", () => {
	it("workspace.json tem id, name, template e folders", () => {
		initWorkspace("Demo");
		const ws = parseWorkspaceFile(wsFile("demo"));
		expect(ws.id).toMatch(/^ws_/);
		expect(ws.name).toBe("Demo");
		expect(ws.template).toBe("flow-main");
		expect(ws.folders).toEqual([]);
	});
});

describe("130.1 AC2 — folder add / remove", () => {
	it("grava a raiz do repositório e o remote do origin", () => {
		initWorkspace("Demo");
		const r = repo(sandbox(), "app", "https://example.com/app.git");
		const sub = join(r, "src");
		mkdirSync(sub);
		const { folder } = addFolder("demo", sub);
		expect(folder).toEqual({ name: "app", path: r, remote: "https://example.com/app.git" });
		expect(parseWorkspaceFile(wsFile("demo")).folders).toEqual([folder]);
	});

	it("repositório sem origin não grava remote; pasta comum é gravada como está", () => {
		initWorkspace("Demo");
		const r = repo(sandbox(), "sem-remote");
		const plain = join(sandbox(), "docs");
		mkdirSync(plain);
		expect(addFolder("demo", r).folder).toEqual({ name: "sem-remote", path: r });
		expect(addFolder("demo", plain).folder).toEqual({ name: "docs", path: realpathSync(plain) });
	});

	it("mesma pasta duas vezes não duplica; nomes iguais ganham sufixo", () => {
		initWorkspace("Demo");
		const a = join(sandbox(), "x");
		const b = join(sandbox(), "x");
		mkdirSync(a);
		mkdirSync(b);
		addFolder("demo", a);
		expect(addFolder("demo", a).added).toBe(false);
		expect(addFolder("demo", b).folder.name).toBe("x-2");
		expect(parseWorkspaceFile(wsFile("demo")).folders).toHaveLength(2);
	});

	it("remove pelo nome e recusa nome inexistente citando as pastas conhecidas", () => {
		initWorkspace("Demo");
		const a = join(sandbox(), "x");
		mkdirSync(a);
		addFolder("demo", a);
		expect(() => removeFolder("demo", "nada")).toThrow(/Pastas: x/);
		removeFolder("demo", "x");
		expect(parseWorkspaceFile(wsFile("demo")).folders).toEqual([]);
	});

	it("preserva campos que não são de 130.1", () => {
		initWorkspace("Demo");
		const file = wsFile("demo");
		const data = JSON.parse(readFileSync(file, "utf-8"));
		writeFileSync(file, JSON.stringify({ ...data, extra: { keep: true } }));
		const a = join(sandbox(), "x");
		mkdirSync(a);
		addFolder("demo", a);
		expect(JSON.parse(readFileSync(file, "utf-8")).extra).toEqual({ keep: true });
	});
});

describe("130.1 AC3/AC4 — busca por pasta", () => {
	it("acha pela própria pasta, subpasta e por um worktree", () => {
		initWorkspace("Demo");
		const r = repo(sandbox(), "app");
		addFolder("demo", r);
		const sub = join(r, "src", "deep");
		mkdirSync(sub, { recursive: true });
		const wt = join(sandbox(), "app-wt");
		git(r, "worktree", "add", "-q", wt, "-b", "feature");

		const self = findWorkspacesForFolder(r).matches;
		expect(self.map((m) => [m.workspaceName, m.via])).toEqual([["demo", "self"]]);
		expect(findWorkspacesForFolder(sub).matches[0].via).toBe("subfolder");
		const viaWt = findWorkspacesForFolder(realpathSync(wt)).matches;
		expect(viaWt.map((m) => [m.workspaceName, m.via])).toEqual([["demo", "worktree"]]);
		expect(findWorkspacesForFolder(join(wt, ".")).matches).toHaveLength(1);
	});

	it("uma pasta em dois workspaces devolve os dois; fora de todos devolve nenhum", () => {
		initWorkspace("Alfa");
		initWorkspace("Beta");
		const r = repo(sandbox(), "app");
		addFolder("alfa", r);
		addFolder("beta", r);
		expect(findWorkspacesForFolder(r).matches.map((m) => m.workspaceName)).toEqual(["alfa", "beta"]);
		expect(findWorkspacesForFolder(sandbox()).matches).toEqual([]);
	});

	it("não confunde irmãs com prefixo comum (app vs app-2)", () => {
		initWorkspace("Demo");
		const parent = sandbox();
		const a = join(parent, "app");
		const b = join(parent, "app-2");
		mkdirSync(a);
		mkdirSync(b);
		addFolder("demo", a);
		expect(findWorkspacesForFolder(b).matches).toEqual([]);
	});

	it("um workspace.json inválido vira erro e não derruba os outros", () => {
		initWorkspace("Bom");
		initWorkspace("Ruim");
		const r = repo(sandbox(), "app");
		addFolder("bom", r);
		writeFileSync(wsFile("ruim"), "{ quebrado");
		const found = findWorkspacesForFolder(r);
		expect(found.matches.map((m) => m.workspaceName)).toEqual(["bom"]);
		expect(found.errors).toHaveLength(1);
		expect(found.errors[0].file).toContain("ruim");
	});

	it("segue links simbólicos de pasta (quando o sistema permite)", () => {
		initWorkspace("Demo");
		const real = join(sandbox(), "real");
		mkdirSync(real);
		const link = join(sandbox(), "link");
		try {
			symlinkSync(real, link, "junction");
		} catch {
			return;
		}
		addFolder("demo", real);
		expect(findWorkspacesForFolder(link).matches).toHaveLength(1);
	});
});

describe("130.1 AC5 — arquivo inválido", () => {
	const cases: Array<[string, string, string]> = [
		["JSON quebrado", "{ nao e json", "(json)"],
		["caminho relativo", JSON.stringify({ id: "ws_1", name: "D", folders: [{ name: "a", path: "rel/a" }] }), "folders[0].path"],
		["name ausente", JSON.stringify({ id: "ws_1" }), "name"],
		["id ausente", JSON.stringify({ name: "D" }), "id"],
		["pasta sem nome", JSON.stringify({ id: "ws_1", name: "D", folders: [{ path: "/abs" }] }), "folders[0].name"],
		["folders não é lista", JSON.stringify({ id: "ws_1", name: "D", folders: {} }), "folders"],
	];
	it.each(cases)("%s cita arquivo e campo e não regrava", (_label, content, field) => {
		initWorkspace("Demo");
		const file = wsFile("demo");
		writeFileSync(file, content);
		let error: unknown;
		try {
			parseWorkspaceFile(file);
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(WorkspaceFileError);
		expect((error as WorkspaceFileError).file).toBe(file);
		expect((error as WorkspaceFileError).field).toBe(field);
		expect((error as Error).message).toContain(file);
		expect(readFileSync(file, "utf-8")).toBe(content);
	});

	it("folder add com arquivo inválido falha e deixa o arquivo igual", () => {
		initWorkspace("Demo");
		const file = wsFile("demo");
		writeFileSync(file, "{ quebrado");
		const a = join(sandbox(), "x");
		mkdirSync(a);
		expect(() => addFolder("demo", a)).toThrow(WorkspaceFileError);
		expect(readFileSync(file, "utf-8")).toBe("{ quebrado");
	});

	it("aceita templateId legado como template", () => {
		initWorkspace("Demo");
		const file = wsFile("demo");
		writeFileSync(file, JSON.stringify({ id: "ws_1", name: "D", templateId: "flow-main" }));
		expect(parseWorkspaceFile(file).template).toBe("flow-main");
	});
});

describe("130.1 AC6 — sem vínculo na pasta", () => {
	it("add, busca e remove não gravam nada na pasta registrada", () => {
		initWorkspace("Demo");
		const r = repo(sandbox(), "app");
		const before = tree(r);
		addFolder("demo", r);
		findWorkspacesForFolder(r);
		removeFolder("demo", "app");
		expect(tree(r)).toEqual(before);
		expect(tree(r)).not.toContain(".letra-link");
	});
});
