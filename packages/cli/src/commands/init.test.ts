import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { init } from "./init.js";
import { getWorkspacePath, slugifyWorkspaceName } from "../workspace/index.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

describe("init command", () => {
	let tmpDir: string;
	/** 130.3: the data of a project lives in its workspace, not in the project. */
	const dataDir = () => getWorkspacePath(slugifyWorkspaceName(basename(tmpDir)));

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-init-test-${Date.now()}`);
		useWorkspaceFixture(tmpDir);
		mkdirSync(tmpDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(dataDir(), { recursive: true, force: true });
		if (existsSync(tmpDir)) {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("should create the workspace with the required files and leave no marker in the project", async () => {
		await init(tmpDir, { yes: true });

		expect(existsSync(fixtureDir(tmpDir))).toBe(false);
		expect(existsSync(join(tmpDir, ".letra-link"))).toBe(false);
		for (const file of ["context.md", "constitution.md", "glossary.md", "constraints.md"]) {
			expect(existsSync(join(dataDir(), file)), file).toBe(true);
		}
		// ITEM-101: nothing nobody reads.
		expect(existsSync(join(dataDir(), "specs", "_template.md"))).toBe(false);
		expect(existsSync(join(dataDir(), "lessons-learned.md"))).toBe(false);
	});

	// Adapters written by init are the stable bootstrap (f62e36d90): they send
	// the agent to the live direction instead of embedding context paths.
	function expectBootstrap(content: string) {
		expect(content).toContain("# Gerado por letra sync. Nao edite manualmente.");
		expect(content).toContain("# Letra Agent Bootstrap");
		expect(content).toContain("letra direction --json");
	}

	it("should generate Cursor adapter", async () => {
		await init(tmpDir, { yes: true, tool: "cursor" });
		expect(existsSync(join(tmpDir, ".cursor", "rules", "letra.mdc"))).toBe(true);

		expectBootstrap(readFileSync(join(tmpDir, ".cursor", "rules", "letra.mdc"), "utf-8"));
	});

	it("should generate Claude Code adapter", async () => {
		await init(tmpDir, { yes: true, tool: "claude-code" });
		expect(existsSync(join(tmpDir, "CLAUDE.md"))).toBe(true);
		// ITEM-27: CLAUDE.md imports AGENTS.md, which carries the bootstrap; Claude Code also gets its MCP config.
		expect(readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8")).toContain("@AGENTS.md");
		expectBootstrap(readFileSync(join(tmpDir, "AGENTS.md"), "utf-8"));
		expect(existsSync(join(tmpDir, ".mcp.json"))).toBe(true);
	});

	it("should generate Windsurf adapter", async () => {
		await init(tmpDir, { yes: true, tool: "windsurf" });
		expect(existsSync(join(tmpDir, ".windsurfrules"))).toBe(true);

		expectBootstrap(readFileSync(join(tmpDir, ".windsurfrules"), "utf-8"));
	});

	it("should generate only the VSCode adapter files, and no editor settings, for Node.js projects", async () => {
		mkdirSync(tmpDir, { recursive: true });
		writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "test" }));
		await init(tmpDir, { yes: true, tool: "vscode" });
		expect(existsSync(join(tmpDir, ".github", "copilot-instructions.md"))).toBe(true);
		// ITEM-128: the Copilot harness reads the project MCP config at the root.
		expect(existsSync(join(tmpDir, ".mcp.json"))).toBe(true);
		expect(existsSync(join(tmpDir, ".vscode", "mcp.json"))).toBe(false);
		// ITEM-100: configuring the editor is not Letra's job.
		expect(existsSync(join(tmpDir, ".vscode", "settings.json"))).toBe(false);
	});
});
