import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { storedWorkflow } from "../test/stored-workflow.js";

const LINK_FILE = ".letra-link";
const LETRA_FOLDER = ".letra";
const CANONICAL_WORKSPACE_DIRS = [
	"harness",
	"specs",
	"decisions",
	"memories",
	"operations",
	"session-log",
	"reports",
	"cache",
] as const;
const CANONICAL_WORKSPACE_FILES = [
	"letra.db",
	"workspace.json",
	"context.md",
	"constitution.md",
	"constraints.md",
	"glossary.md",
] as const;

describe("init --workspace", () => {
	let tmpRoot: string | null = null;

	afterEach(() => {
		vi.resetModules();
		vi.doUnmock("node:os");
		if (tmpRoot && existsSync(tmpRoot)) {
			rmSync(tmpRoot, { recursive: true, force: true });
		}
		tmpRoot = null;
	});

	it("creates an external data directory and links the selected project folder", async () => {
		tmpRoot = join(tmpdir(), `letra-init-workspace-${Date.now()}`);
		const homeDir = join(tmpRoot, "home");
		const projectDir = join(tmpRoot, "project-a");

		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({
			...actualOs,
			homedir: () => homeDir,
		}));

		const { init } = await import("./init.js");
		await init(projectDir, { workspace: "Meu Produto" });

		const dataDir = join(homeDir, ".letra", "workspaces", "meu-produto");
		expect(existsSync(dataDir)).toBe(true);
		expect(existsSync(join(projectDir, LINK_FILE))).toBe(false);
		const registered = JSON.parse(readFileSync(join(dataDir, "workspace.json"), "utf-8"));
		expect(registered.folders).toHaveLength(1);
		expect(existsSync(join(projectDir, LETRA_FOLDER))).toBe(false);
		expect(existsSync(join(projectDir, "letra.manifest.json"))).toBe(false);

		for (const dir of CANONICAL_WORKSPACE_DIRS) {
			expect(existsSync(join(dataDir, dir))).toBe(true);
		}
		for (const file of CANONICAL_WORKSPACE_FILES) {
			expect(existsSync(join(dataDir, file))).toBe(true);
		}

		const workflow = storedWorkflow(dataDir);
		expect(workflow.locations).toEqual([
			{
				id: expect.stringMatching(/^loc-/),
				path: projectDir.replace(/\\/g, "/"),
				label: "project-a",
				adapters: [],
			},
		]);
	});
});
