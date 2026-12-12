import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VERSION = "v0.2.0";

// ITEM-138 AC4: the harness is the workspace's own, or the read-only one the package ships.
// Nothing is looked up in, or written to, the home outside a workspace.
describe("harness resolution", () => {
	let sandbox: string;
	let home: string;
	let project: string;

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "letra-harness-resolve-"));
		home = join(sandbox, "home");
		project = join(sandbox, "project");
		mkdirSync(project, { recursive: true });
		vi.resetModules();
		vi.doMock("node:os", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:os")>();
			return { ...actual, homedir: () => home };
		});
	});

	afterEach(() => {
		vi.doUnmock("node:os");
		vi.resetModules();
		rmSync(sandbox, { recursive: true, force: true });
	});

	function harnessAt(...segments: string[]): string {
		const root = join(...segments);
		mkdirSync(join(root, "flows"), { recursive: true });
		return root;
	}

	async function loadResolver() {
		return (await import("./loader.js")).resolveHarnessRoot;
	}

	describe("resolveHarnessRoot", () => {
		it("prefers the workspace's own harness when it exists", async () => {
			// The fixture must be created after the mocked home is in place: dynamic import.
			const { fixtureDir } = await import("../test/workspace-fixture.js");
			const local = harnessAt(fixtureDir(project), "harness", VERSION);

			expect((await loadResolver())(project, VERSION)).toBe(local);
		});

		it("ignores a harness left in the home: ~/.letra/harness and shared-harness are gone", async () => {
			harnessAt(home, ".letra", "shared-harness", VERSION);
			harnessAt(home, ".letra", "harness", VERSION);
			const { getDefaultHarnessSource } = await import("../workspace/resolution.js");

			expect((await loadResolver())(project, VERSION)).toBe(getDefaultHarnessSource(VERSION));
		});

		it("reads the default harness from the package when the workspace has none, without writing anything", async () => {
			const { fixtureDir } = await import("../test/workspace-fixture.js");
			fixtureDir(project);
			const { getDefaultHarnessSource } = await import("../workspace/resolution.js");
			const before = readdirSync(join(home, ".letra"));

			const resolved = (await loadResolver())(project, VERSION);

			expect(resolved).toBe(getDefaultHarnessSource(VERSION));
			expect(existsSync(join(resolved, "flows"))).toBe(true);
			expect(readdirSync(join(home, ".letra"))).toEqual(before);
		});
	});

	describe("getHarnessDir", () => {
		it("lives inside the workspace it is given", async () => {
			const { getHarnessDir } = await import("../workspace/index.js");
			expect(getHarnessDir(join(sandbox, "ws"))).toBe(join(sandbox, "ws", "harness"));
		});
	});

	describe("initWorkspace", () => {
		it("creates only workspaces/<name> in ~/.letra", async () => {
			const { initWorkspace } = await import("../workspace/index.js");
			initWorkspace("Demo");
			expect(readdirSync(join(home, ".letra"))).toEqual(["workspaces"]);
			expect(readdirSync(join(home, ".letra", "workspaces"))).toEqual(["demo"]);
		});
	});

	describe("ensureDefaultHarness", () => {
		it("copies the default harness into the workspace and nowhere else", async () => {
			const { ensureDefaultHarness } = await import("../workspace/index.js");
			const { writeGateForNewWorkspace } = await import("../write-gate/workspace.js");
			const ws = join(sandbox, "ws");
			const dest = ensureDefaultHarness(ws, writeGateForNewWorkspace(ws), VERSION);

			expect(dest).toBe(join(ws, "harness", VERSION));
			expect(readdirSync(join(dest, "flows")).length).toBeGreaterThan(0);
			expect(existsSync(join(home, ".letra"))).toBe(false);
		});
	});
});
