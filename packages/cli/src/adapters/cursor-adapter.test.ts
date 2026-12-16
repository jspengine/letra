import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import hookCommand from "../commands/hook.js";
import { CURSOR_GUARD_COMMAND, mergeCursorHooks } from "./cursor-hooks.js";
import { detectGeneratedArtifacts, regenerateLocationAdapters } from "./regenerate.js";
import { generateAdapters } from "./generate.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-127 (spec adaptador-cursor): Cursor gets a project rule, MCP and the state-file guard.

const STATE_FILE = ["work", "flow.json"].join("");

describe("the Cursor adapter (ITEM-127)", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "letra-cursor-adapter-"));
		useWorkspaceFixture(root);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const read = (path: string) => readFileSync(join(root, path), "utf8");
	const generate = (tools: string[]) =>
		generateAdapters(root, tools, { source: "sync", quiet: true });

	it("AC1: the project rule is a .mdc with frontmatter and the bootstrap, and .cursorrules is not generated", () => {
		generate(["cursor"]);
		const rule = read(".cursor/rules/letra.mdc");
		expect(rule.startsWith("---\ndescription: ")).toBe(true);
		const frontmatter = rule.split("\n---\n")[0] ?? "";
		expect(frontmatter).toContain("alwaysApply: true");
		expect(rule).toContain("# Letra Agent Bootstrap");
		expect(rule).toContain("Gerado por letra");
		expect(existsSync(join(root, ".cursorrules"))).toBe(false);
	});

	describe("AC2: the old .cursorrules", () => {
		it("still tells the project uses Cursor, and the sync never touches it", () => {
			writeFileSync(join(root, ".cursorrules"), "# minhas regras\n");
			expect(detectGeneratedArtifacts(root)).not.toContain("cursor-rules");
			regenerateLocationAdapters(root, { tools: ["cursor"], source: "sync" });
			expect(read(".cursorrules")).toBe("# minhas regras\n");
			expect(existsSync(join(root, ".cursor", "rules", "letra.mdc"))).toBe(true);
		});

		it("a rule Letra generated is recognised by its header after the frontmatter, so a later sync updates it", () => {
			generate(["cursor"]);
			const result = regenerateLocationAdapters(root, { tools: ["cursor"], source: "sync" });
			const rule = result.files.find((file) => file.artifactId === "cursor-rules");
			expect(rule?.action).toBe("unchanged");
			expect(detectGeneratedArtifacts(root)).toContain("cursor-rules");
		});

		it("a rule file the person wrote is a conflict, not overwritten", () => {
			mkdirSync(join(root, ".cursor", "rules"), { recursive: true });
			writeFileSync(
				join(root, ".cursor", "rules", "letra.mdc"),
				"---\ndescription: minha\n---\nregra minha\n",
			);
			const result = regenerateLocationAdapters(root, { tools: ["cursor"], source: "sync" });
			expect(result.files.find((file) => file.artifactId === "cursor-rules")?.action).toBe(
				"conflict",
			);
			expect(read(".cursor/rules/letra.mdc")).toContain("regra minha");
		});
	});

	describe("AC3: .cursor/hooks.json", () => {
		it("carries version 1 and the guard on beforeShellExecution", () => {
			generate(["cursor"]);
			expect(JSON.parse(read(".cursor/hooks.json"))).toEqual({
				version: 1,
				hooks: { beforeShellExecution: [{ command: CURSOR_GUARD_COMMAND }] },
			});
		});

		it("keeps the person's own hooks and entries", () => {
			mkdirSync(join(root, ".cursor"), { recursive: true });
			const mine = {
				version: 1,
				hooks: {
					beforeShellExecution: [{ command: "./audit.sh" }],
					afterFileEdit: [{ command: "./fmt.sh" }],
				},
			};
			writeFileSync(join(root, ".cursor", "hooks.json"), `${JSON.stringify(mine)}\n`);
			generate(["cursor"]);
			const merged = JSON.parse(read(".cursor/hooks.json"));
			expect(merged.hooks.beforeShellExecution).toEqual([
				{ command: "./audit.sh" },
				{ command: CURSOR_GUARD_COMMAND },
			]);
			expect(merged.hooks.afterFileEdit).toEqual([{ command: "./fmt.sh" }]);
		});

		it("does not add the guard twice, and refuses a file it cannot read as JSON", () => {
			const once = mergeCursorHooks("", ".cursor/hooks.json");
			expect(mergeCursorHooks(once, ".cursor/hooks.json")).toBe(once);
			expect(() => mergeCursorHooks("// not json", ".cursor/hooks.json")).toThrow(
				/not plain JSON/,
			);
		});
	});

	describe("AC4: letra hook guard --format cursor", () => {
		async function guard(payload: string | object) {
			const out: string[] = [];
			const err: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation(
				((chunk: unknown) => (out.push(String(chunk)), true)) as never,
			);
			vi.spyOn(process.stderr, "write").mockImplementation(
				((chunk: unknown) => (err.push(String(chunk)), true)) as never,
			);
			const previousTTY = process.stdin.isTTY;
			Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
			const { Readable } = await import("node:stream");
			const stdin = Readable.from([
				typeof payload === "string" ? payload : JSON.stringify(payload),
			]);
			const spy = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as never);
			process.exitCode = undefined;
			try {
				await hookCommand().parseAsync(["guard", "--format", "cursor"], { from: "user" });
			} finally {
				spy.mockRestore();
				Object.defineProperty(process.stdin, "isTTY", {
					value: previousTTY,
					configurable: true,
				});
				vi.restoreAllMocks();
			}
			return { out: out.join(""), err: err.join(""), exitCode: process.exitCode };
		}

		it("denies a shell command that touches a state file, with the reason and the next command", async () => {
			const { out } = await guard({ command: `cat ${join(fixtureDir(root), STATE_FILE)}`, cwd: root });
			const answer = JSON.parse(out);
			expect(answer.permission).toBe("deny");
			expect(answer.user_message).toContain("arquivo de estado");
			expect(JSON.parse(answer.agent_message)).toMatchObject({
				reasonCode: "STATE_FILE_ACCESS_DENIED",
				nextCommand: "letra direction --json",
			});
		});

		it("allows any other command", async () => {
			const { out } = await guard({ command: "npm test", cwd: root });
			expect(JSON.parse(out)).toEqual({ permission: "allow" });
		});

		it("an unreadable payload is refused with exit code 2", async () => {
			const { err, exitCode } = await guard("{not json");
			expect(err).toContain("STATE_FILE_ACCESS_DENIED");
			expect(exitCode).toBe(2);
		});

		it("the Claude Code format still answers in its own shape", async () => {
			const out: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation(
				((chunk: unknown) => (out.push(String(chunk)), true)) as never,
			);
			const { Readable } = await import("node:stream");
			Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
			const spy = vi
				.spyOn(process, "stdin", "get")
				.mockReturnValue(
					Readable.from([
						JSON.stringify({
							tool_name: "Bash",
							tool_input: { command: `cat ${join(fixtureDir(root), STATE_FILE)}` },
							cwd: root,
						}),
					]) as never,
				);
			try {
				await new Command()
					.addCommand(hookCommand())
					.parseAsync(["hook", "guard"], { from: "user" });
			} finally {
				spy.mockRestore();
				vi.restoreAllMocks();
			}
			expect(JSON.parse(out.join("")).hookSpecificOutput.permissionDecision).toBe("deny");
		});
	});

	it("AC5: Claude Code and VS Code get the same files as before, and the MCP config of Cursor is unchanged", () => {
		generate(["claude-code", "vscode", "cursor"]);
		expect(JSON.parse(read(".cursor/mcp.json"))).toEqual({
			mcpServers: { letra: { command: "letra", args: ["mcp", "serve", "--stdio"] } },
		});
		expect(existsSync(join(root, ".github", "copilot-instructions.md"))).toBe(true);
		expect(existsSync(join(root, "CLAUDE.md"))).toBe(true);
		expect(existsSync(join(root, ".cursor", "hooks.json"))).toBe(true);
		const withoutCursor = mkdtempSync(join(tmpdir(), "letra-cursor-adapter-other-"));
		try {
			useWorkspaceFixture(withoutCursor);
			generateAdapters(withoutCursor, ["claude-code", "vscode"], {
				source: "sync",
				quiet: true,
			});
			expect(existsSync(join(withoutCursor, ".cursor"))).toBe(false);
		} finally {
			rmSync(withoutCursor, { recursive: true, force: true });
		}
	});

	it("AC6: generating twice yields identical files", () => {
		generate(["cursor"]);
		const files = [".cursor/rules/letra.mdc", ".cursor/mcp.json", ".cursor/hooks.json"];
		const first = files.map(read);
		generate(["cursor"]);
		expect(files.map(read)).toEqual(first);
	});
});
