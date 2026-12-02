import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasSubstantiveContent } from "../workspace/substantive.js";
import {
	GOVERNANCE_FILES,
	detectGovernanceNotFilled,
	governanceSkeleton,
} from "../workspace/governance-skeleton.js";

// ITEM-101 (spec contexto-inicial-do-projeto): governance files start as empty skeletons.

const AGENT_VARIABLES = [
	"AI_AGENT",
	"CLAUDECODE",
	"CODEX_SANDBOX",
	"CODEX_SANDBOX_NETWORK_DISABLED",
	"CURSOR_AGENT",
];
const FORBIDDEN = [
	/letra/i,
	/Adapter layer/,
	/memory format/,
	/Specs thin/i,
	/TypeScript estrito/,
	/Zero dependencies/,
];

describe("governance skeleton (ITEM-101)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let output: string[];
	let previousExitCode: typeof process.exitCode;

	async function loadInit() {
		vi.resetModules();
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		(await import("../identity/presence.js")).setHumanPresenceConfirmerForTests(
			async () => null,
		);
		return import("./init.js");
	}

	function project(name: string, stack = false): string {
		const dir = join(tmpRoot, name);
		mkdirSync(dir, { recursive: true });
		if (stack) writeFileSync(join(dir, "package.json"), '{"name":"x"}');
		return dir;
	}

	const workspaceDirOf = (name: string) => join(homeDir, ".letra", "workspaces", name);

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "letra-init-contexto-"));
		homeDir = join(tmpRoot, "home");
		output = [];
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		vi.spyOn(console, "log").mockImplementation(
			(...args: unknown[]) => void output.push(args.map(String).join(" ")),
		);
		for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	function expectSkeleton(dir: string): void {
		for (const file of GOVERNANCE_FILES) {
			const path = join(dir, file);
			expect(existsSync(path), file).toBe(true);
			const text = readFileSync(path, "utf8");
			for (const pattern of FORBIDDEN)
				expect(text, `${file} ${pattern}`).not.toMatch(pattern);
			expect(hasSubstantiveContent(path), file).toBe(false);
		}
	}

	it("AC1/AC2: external, local and board workspace start as empty skeletons without Letra text", async () => {
		const { init } = await loadInit();
		await init(project("ext"), { yes: true, tool: "cursor" });
		expectSkeleton(workspaceDirOf("ext"));

		const local = project("loc");
		await init(local, { yes: true, local: true, tool: "cursor" });
		expectSkeleton(join(local, ".letra"));

		const { initWorkspace } = await import("../workspace/index.js");
		expectSkeleton(initWorkspace("board").workspaceDir);
	});

	it("AC3: the detected stack is a comment, not content, and no opinion rules remain", async () => {
		const { init } = await loadInit();
		await init(project("node", true), { yes: true, tool: "cursor" });
		const context = readFileSync(join(workspaceDirOf("node"), "context.md"), "utf8");
		expect(context).toContain("<!-- Stack detectada: Node.js -->");
		expect(hasSubstantiveContent(join(workspaceDirOf("node"), "context.md"))).toBe(false);
	});

	it("AC4: the three paths produce identical governance files for the same project", async () => {
		const { init } = await loadInit();
		await init(project("same-ext", true), { yes: true, tool: "cursor" });
		const local = project("same-loc", true);
		await init(local, { yes: true, local: true, tool: "cursor" });
		for (const file of GOVERNANCE_FILES) {
			expect(readFileSync(join(local, ".letra", file), "utf8")).toBe(
				readFileSync(join(workspaceDirOf("same-ext"), file), "utf8"),
			);
		}
		const { initWorkspace } = await import("../workspace/index.js");
		const board = initWorkspace("same-board").workspaceDir;
		for (const file of GOVERNANCE_FILES) {
			expect(readFileSync(join(board, file), "utf8")).toBe(governanceSkeleton()[file]);
		}
	});

	it("AC5: doctor reports the files without content, and only those", async () => {
		const { init } = await loadInit();
		await init(project("dr"), { yes: true, tool: "cursor" });
		const dir = workspaceDirOf("dr");
		expect(detectGovernanceNotFilled(dir)?.files).toEqual([
			"constitution.md",
			"glossary.md",
			"context.md",
		]);
		writeFileSync(join(dir, "constitution.md"), "# Constitution\n\nNunca expor segredos.\n");
		expect(detectGovernanceNotFilled(dir)?.files).toEqual(["glossary.md", "context.md"]);
		writeFileSync(join(dir, "glossary.md"), "**Item**: unidade de trabalho.\n");
		writeFileSync(join(dir, "context.md"), "Projeto de teste.\n");
		expect(detectGovernanceNotFilled(dir)).toBeNull();
	});

	it("AC6: the init summary says which files still need filling", async () => {
		const { init } = await loadInit();
		await init(project("sum"), { yes: true, tool: "cursor" });
		expect(output.join("\n")).toMatch(
			/Preencher:.*constitution\.md.*glossary\.md.*context\.md/,
		);
	});

	it("AC7: nothing nobody reads is generated", async () => {
		const { init } = await loadInit();
		await init(project("none"), { yes: true, tool: "cursor" });
		const dir = workspaceDirOf("none");
		for (const path of [
			"lessons-learned.md",
			"specs/_template.md",
			"specs/_template",
			"adapters",
		]) {
			expect(existsSync(join(dir, path)), path).toBe(false);
		}
		const local = project("none-local");
		await init(local, { yes: true, local: true, tool: "cursor" });
		for (const path of [
			"lessons-learned.md",
			"specs/_template.md",
			"specs/_template",
			"adapters",
		]) {
			expect(existsSync(join(local, ".letra", path)), path).toBe(false);
		}
	});

	it.each(["claude-code", "cursor", "vscode"])(
		"AC8: --tool %s gets the skeleton and instructions that cite no missing governance file",
		async (tool) => {
			const { init } = await loadInit();
			const dir = project(`tool-${tool}`);
			await init(dir, { yes: true, tool });
			expectSkeleton(workspaceDirOf(`tool-${tool}`));
			const { filesForTool } = await import("./init-tools.js");
			for (const file of filesForTool(tool)) {
				const text = readFileSync(join(dir, file), "utf8");
				for (const governance of GOVERNANCE_FILES) {
					if (text.includes(governance))
						expect(existsSync(join(workspaceDirOf(`tool-${tool}`), governance))).toBe(
							true,
						);
				}
			}
		},
	);
});
