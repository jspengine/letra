import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addFolder } from "./folders.js";
import { initWorkspace } from "./index.js";
import { clearWorkspaceCache, resolveDataDir, resolveWorkspaceRoot } from "./resolver.js";

// ITEM-138 AC1: the implicit rules (workflow.json in the folder, .letra-link, manifest,
// local .letra/, <cwd>/.letra fallback) no longer resolve a workspace. Only --workspace,
// LETRA_WORKSPACE, the session choice and a folder registered in workspace.json do.
// The names are spelled out here on purpose: the production constants are going away.
const OLD_LINK_FILE = ".letra-link";
const OLD_LOCAL_FOLDER = ".letra";

const sandboxes: string[] = [];
const saved = {
	home: process.env.HOME,
	profile: process.env.USERPROFILE,
	workspace: process.env.LETRA_WORKSPACE,
	argv: process.argv,
};

function sandbox(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "letra-130-3-")));
	sandboxes.push(dir);
	return dir;
}

function workflow(name: string) {
	return {
		version: "1.0",
		name,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		stages: [],
		items: [],
		tools: [],
		primaryItemId: null,
	};
}

function tree(dir: string): string[] {
	return readdirSync(dir, { recursive: true }).map(String).sort();
}

let home: string;
beforeEach(() => {
	home = sandbox();
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	Reflect.deleteProperty(process.env, "LETRA_WORKSPACE");
	process.argv = saved.argv.filter(
		(arg, i, all) => arg !== "--workspace" && all[i - 1] !== "--workspace",
	);
	clearWorkspaceCache();
});
afterEach(() => {
	process.env.HOME = saved.home;
	process.env.USERPROFILE = saved.profile;
	if (saved.workspace === undefined) Reflect.deleteProperty(process.env, "LETRA_WORKSPACE");
	else process.env.LETRA_WORKSPACE = saved.workspace;
	process.argv = saved.argv;
	for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true });
	clearWorkspaceCache();
});

/** One folder per old rule, each holding the marker that used to resolve a workspace. */
const OLD_RULES: Array<{ rule: string; plant: (folder: string) => void }> = [
	{
		rule: "workflow.json in the folder (direct)",
		plant: (folder) =>
			writeFileSync(join(folder, "workflow.json"), JSON.stringify(workflow("direct"))),
	},
	{
		rule: ".letra-link to a data directory (linked)",
		plant: (folder) => {
			const data = sandbox();
			writeFileSync(join(data, "workflow.json"), JSON.stringify(workflow("linked")));
			writeFileSync(join(folder, OLD_LINK_FILE), `${data}\n`);
		},
	},
	{
		rule: ".letra-link to a legacy .letra/ data directory (linked)",
		plant: (folder) => {
			const data = sandbox();
			mkdirSync(join(data, OLD_LOCAL_FOLDER), { recursive: true });
			writeFileSync(
				join(data, OLD_LOCAL_FOLDER, "workflow.json"),
				JSON.stringify(workflow("nested")),
			);
			writeFileSync(join(folder, OLD_LINK_FILE), `${data}\n`);
		},
	},
	{
		rule: "broken .letra-link (linked, invalid)",
		plant: (folder) =>
			writeFileSync(join(folder, OLD_LINK_FILE), `${join(folder, "missing")}\n`),
	},
	{
		rule: "letra.manifest.json (manifest)",
		plant: (folder) =>
			writeFileSync(join(folder, "letra.manifest.json"), JSON.stringify({ version: 1 })),
	},
	{
		rule: ".letra/manifest.json (manifest)",
		plant: (folder) => {
			mkdirSync(join(folder, OLD_LOCAL_FOLDER), { recursive: true });
			writeFileSync(
				join(folder, OLD_LOCAL_FOLDER, "manifest.json"),
				JSON.stringify({ version: 1 }),
			);
		},
	},
	{
		rule: "local .letra/ with state (local)",
		plant: (folder) => {
			mkdirSync(join(folder, OLD_LOCAL_FOLDER), { recursive: true });
			writeFileSync(
				join(folder, OLD_LOCAL_FOLDER, "workflow.json"),
				JSON.stringify(workflow("local")),
			);
		},
	},
	{
		rule: "nothing at all (the <cwd>/.letra fallback)",
		plant: () => {},
	},
];

describe("130.3 AC1 — regras antigas não resolvem", () => {
	for (const { rule, plant } of OLD_RULES) {
		describe(rule, () => {
			it("does not resolve a workspace from the folder itself", () => {
				const folder = sandbox();
				plant(folder);

				const resolved = resolveWorkspaceRoot(folder);

				expect(resolved.type).toBe("none");
				expect(resolveDataDir(folder)).toBeNull();
			});

			it("does not resolve a workspace from a subfolder either (no walking up)", () => {
				const folder = sandbox();
				plant(folder);
				const sub = join(folder, "a", "b");
				mkdirSync(sub, { recursive: true });

				expect(resolveWorkspaceRoot(sub).type).toBe("none");
			});

			it("writes nothing while failing to resolve", () => {
				const folder = sandbox();
				plant(folder);
				const before = tree(folder);
				const homeBefore = tree(home);

				resolveWorkspaceRoot(folder);

				expect(tree(folder)).toEqual(before);
				expect(tree(home)).toEqual(homeBefore);
			});
		});
	}

	it("ignores a stray .letra-link in the home directory", () => {
		const data = sandbox();
		writeFileSync(join(data, "workflow.json"), JSON.stringify(workflow("home")));
		writeFileSync(join(home, OLD_LINK_FILE), `${data}\n`);
		const project = join(home, "projects", "app");
		mkdirSync(project, { recursive: true });

		expect(resolveWorkspaceRoot(project).type).toBe("none");
		expect(resolveWorkspaceRoot(home).type).toBe("none");
	});
});

describe("130.3 AC1 — o que continua resolvendo", () => {
	it("resolves a folder registered in exactly one workspace.json (suggested)", () => {
		const folder = sandbox();
		const { workspaceDir } = initWorkspace("Demo");
		addFolder("demo", folder);

		const resolved = resolveWorkspaceRoot(folder);

		expect(resolved.type).toBe("suggested");
		expect(resolved.workspaceDir).toBe(workspaceDir);
	});

	it("a registered folder wins over an old marker sitting in it", () => {
		const folder = sandbox();
		writeFileSync(join(folder, "workflow.json"), JSON.stringify(workflow("old")));
		const { workspaceDir } = initWorkspace("Demo");
		addFolder("demo", folder);

		const resolved = resolveWorkspaceRoot(folder);

		expect(resolved.type).toBe("suggested");
		expect(resolved.workspaceDir).toBe(workspaceDir);
	});

	it("LETRA_WORKSPACE resolves by workspace name from any folder (env)", () => {
		const { workspaceDir } = initWorkspace("Demo");
		process.env.LETRA_WORKSPACE = "demo";

		const resolved = resolveWorkspaceRoot(sandbox());

		expect(resolved.type).toBe("env");
		expect(resolved.workspaceDir).toBe(workspaceDir);
	});

	it("--workspace resolves by workspace name from any folder (flag)", () => {
		const { workspaceDir } = initWorkspace("Demo");
		process.argv = [...saved.argv, "--workspace", "demo"];

		const resolved = resolveWorkspaceRoot(sandbox());

		expect(resolved.type).toBe("flag");
		expect(resolved.workspaceDir).toBe(workspaceDir);
	});

	it("an explicit workspace that does not exist does not fall back to an old marker", () => {
		const folder = sandbox();
		writeFileSync(join(folder, "workflow.json"), JSON.stringify(workflow("old")));
		process.env.LETRA_WORKSPACE = "does-not-exist";

		expect(resolveWorkspaceRoot(folder).type).toBe("none");
	});
});
