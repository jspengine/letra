/**
 * ITEM-95 (spec terminal-nasce-com-o-estado): every terminal starts knowing the
 * state, and no agent opens the state files directly.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GUARD_COMMAND, GUARD_MATCHER, SESSION_START_COMMAND, applyClaudeSessionHooks, installSessionHooks, removeSessionHooks } from "../adapters/claude-session-hooks.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { syncNow } from "../commands/sync.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { evaluateGuard, guardHookOutput, isProtectedByName, isProtectedPath, STATE_FILE_ACCESS_DENIED } from "./guard.js";
import { SESSION_START_FAILED, sessionStartContext, sessionStartOutput, unavailableContext } from "./session-start.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(here, "..", "index.ts");
// The temp workspaces have no node_modules: the loader is resolved from here, by absolute URL.
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.resetModules();
	vi.doUnmock("../agent-direction/resume.js");
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	clearWorkspaceCache();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	useWorkspaceFixture(dir);
	roots.push(dir);
	return dir;
}

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

/** A project linked to an external data dir, as `letra init` creates it. */
function linkedWorkspace(tools: string[]): { project: string; data: string } {
	const data = tempDir("letra-hooks-data-");
	const project = tempDir("letra-hooks-project-");
	writeFileSync(
		join(fixtureDir(data), "workflow.json"),
		JSON.stringify({
			version: "1.0",
			name: "Hooks",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			stages: [{ id: "code", name: "Code", order: 0 }],
			items: [],
			tools,
		}),
	);
	writeFileSync(join(project, ".letra-link"), `${data}\n`);
	return { project, data };
}

describe("AC1 — the SessionStart hook injects the resume", () => {
	it("the hook the adapter generates runs letra hook session-start", () => {
		const settings = JSON.parse(installSessionHooks("", "settings.local.json"));
		const start = settings.hooks.SessionStart;
		expect(start).toHaveLength(1);
		expect(start[0].hooks[0]).toMatchObject({ type: "command", command: SESSION_START_COMMAND });
		expect(SESSION_START_COMMAND.startsWith("letra hook session-start")).toBe(true);
	});

	it("its context is the resume of the workspace, wrapped the way Claude Code reads it", async () => {
		const root = fixture();
		const context = await sessionStartContext(root);
		expect(context).toContain("Letra resume");
		const output = JSON.parse(sessionStartOutput(context));
		expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
		expect(output.hookSpecificOutput.additionalContext).toBe(context);
		expect(context.length).toBeLessThanOrEqual(1500);
	});

	it("the real CLI answers the hook protocol on stdin and stdout", () => {
		const root = fixture();
		const stdout = execFileSync(process.execPath, ["--import", tsxLoader, cliEntry, "hook", "session-start"], {
			cwd: root,
			input: JSON.stringify({ hook_event_name: "SessionStart", cwd: root }),
			encoding: "utf8",
			timeout: 60000,
			windowsHide: true,
		});
		const output = JSON.parse(stdout);
		expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
		expect(output.hookSpecificOutput.additionalContext).toContain("Letra resume");
	}, 70000);
});

describe("AC2 — two terminals read the same state", () => {
	it("opened at different times and from different directories, they get the same items, criteria and commands", async () => {
		const root = fixture();
		mkdirSync(join(root, "sub"), { recursive: true });
		const first = await sessionStartContext(root, Date.now());
		const second = await sessionStartContext(join(root, "sub"), Date.now() + 5 * 60_000);
		const withoutSession = (text: string) => text.split("\n").filter((line) => !line.startsWith("Executor:")).join("\n");
		// The two terminals read the same workspace: the same items, criteria and commands.
		expect(withoutSession(second)).toBe(withoutSession(first));
		expect(withoutSession(first)).toBe(withoutSession(await sessionStartContext(root, Date.now() + 5 * 60_000)));
	});
});

describe("AC3 — a resume that cannot be built does not stop the session", () => {
	it("the context says so, with the command that diagnoses it", async () => {
		vi.resetModules();
		vi.doMock("../agent-direction/resume.js", () => ({
			buildResume: () => {
				throw new Error("workflow ilegível");
			},
			renderResume: () => "",
		}));
		const { sessionStartContext: broken } = await import("./session-start.js");
		const context = await broken(tmpdir());
		expect(context).toContain(SESSION_START_FAILED);
		expect(context).toContain("workflow ilegível");
		expect(context).toContain("letra doctor");
		expect(unavailableContext("x")).toContain("Próximo passo: letra doctor");
	});

	it("the generated command falls back to a warning when the CLI is missing or fails", () => {
		expect(SESSION_START_COMMAND).toContain("||");
		expect(SESSION_START_COMMAND).toContain("letra doctor");
	});
});

describe("AC4 — the guard refuses the state and identity files", () => {
	const dataDir = join(tmpdir(), "letra-guard-data");

	it("refuses workflow.json, runs.json, operations and identity keys, for reading and for writing", () => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["Read", { file_path: join(fixtureDir(dataDir), "workflow.json") }],
			["Edit", { file_path: join(fixtureDir(dataDir), "runtime", "runs.json") }],
			["Write", { file_path: join(fixtureDir(dataDir), "identity", "keys", "private.pem") }],
			["Read", { file_path: join(fixtureDir(dataDir), "operations", "idempotency.json") }],
			["Bash", { command: `cat ${join(fixtureDir(dataDir), "workflow.json")}` }],
			["PowerShell", { command: `Get-Content "${join(fixtureDir(dataDir), "operations", "idempotency.json")}"` }],
			["Bash", { command: `echo {} > ${join(fixtureDir(dataDir), "workflow.json")}` }],
		];
		for (const [tool, input] of cases) {
			const refusal = evaluateGuard({ tool_name: tool, tool_input: input, cwd: tmpdir() }, [dataDir]);
			expect(refusal, `${tool} ${JSON.stringify(input)}`).toMatchObject({
				outcome: "rejected",
				reasonCode: STATE_FILE_ACCESS_DENIED,
				humanRequired: false,
			});
			expect(refusal?.nextCommand).toBe("letra direction --json");
		}
	});

	it("answers the PreToolUse protocol with a denial whose reason is the refusal", () => {
		const refusal = evaluateGuard({ tool_name: "Read", tool_input: { file_path: join(fixtureDir(dataDir), "workflow.json") }, cwd: tmpdir() }, [dataDir]);
		const output = JSON.parse(guardHookOutput(refusal!));
		expect(output.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
		expect(JSON.parse(output.hookSpecificOutput.permissionDecisionReason)).toMatchObject({
			reasonCode: STATE_FILE_ACCESS_DENIED,
			humanRequired: false,
			nextCommand: "letra direction --json",
		});
	});

	it("the real CLI denies a read of the data dir's workflow.json and lets a spec through", () => {
		const root = fixture();
		const run = (tool: string, toolInput: Record<string, unknown>) =>
			execFileSync(process.execPath, ["--import", tsxLoader, cliEntry, "hook", "guard"], {
				cwd: root,
				input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, cwd: root }),
				encoding: "utf8",
				timeout: 60000,
				windowsHide: true,
			});
		const denied = JSON.parse(run("Read", { file_path: join(fixtureDir(root), "workflow.json") }));
		expect(denied.hookSpecificOutput.permissionDecision).toBe("deny");
		expect(run("Read", { file_path: join(fixtureDir(root), "specs", "bench-primary", "spec.md") })).toBe("");
	}, 120000);

	it("recognizes the protected paths of a data dir and nothing else", () => {
		expect(isProtectedPath(join(fixtureDir(dataDir), "workflow.json"), dataDir)).toBe(true);
		expect(isProtectedPath(join(fixtureDir(dataDir), "identity", "keys", "used", "abc"), dataDir)).toBe(true);
		expect(isProtectedPath(join(fixtureDir(dataDir), "specs", "x", "spec.md"), dataDir)).toBe(false);
		expect(isProtectedPath(join(fixtureDir(dataDir), "decisions", "workflow.json.md"), dataDir)).toBe(false);
		expect(isProtectedPath(join(dataDir, "..", "elsewhere", "workflow.json"), dataDir)).toBe(false);
	});

	it("closes on protected access by name when the data dir cannot be resolved", () => {
		expect(isProtectedByName("C:/anywhere/.letra/workflow.json")).toBe(true);
		expect(isProtectedByName("/x/identity/keys/private.pem")).toBe(true);
		expect(isProtectedByName("/x/runtime/runs.json")).toBe(true);
		expect(isProtectedByName("/x/src/index.ts")).toBe(false);
	});
});

describe("AC5 — no undue block", () => {
	const dataDir = join(tmpdir(), "letra-guard-data");

	it("lets specs, decisions and project files through", () => {
		for (const [tool, input] of [
			["Read", { file_path: join(fixtureDir(dataDir), "specs", "x", "spec.md") }],
			["Read", { file_path: join(fixtureDir(dataDir), "decisions", "adr.md") }],
			["Edit", { file_path: join(tmpdir(), "project", "src", "index.ts") }],
			["Write", { file_path: join(tmpdir(), "project", "package.json") }],
			["Bash", { command: "npm test && git status" }],
			["Grep", { pattern: "workflow", path: join(tmpdir(), "project", "src") }],
		] as Array<[string, Record<string, unknown>]>) {
			expect(evaluateGuard({ tool_name: tool, tool_input: input, cwd: tmpdir() }, [dataDir]), `${tool} ${JSON.stringify(input)}`).toBeNull();
		}
	});

	it("never blocks a letra command, even when its reason names a state file", () => {
		const command = `letra operation claim ITEM-1 --actor implementer --executor x:1 --capability write_code --expected-revision sha256:abc --reason "ler o ${join(fixtureDir(dataDir), "workflow.json")} nao pode"`;
		expect(evaluateGuard({ tool_name: "Bash", tool_input: { command }, cwd: dataDir }, [dataDir])).toBeNull();
		expect(evaluateGuard({ tool_name: "Bash", tool_input: { command: "letra direction --json && npm test" }, cwd: dataDir }, [dataDir])).toBeNull();
	});

	it("still blocks a state file after a letra command in the same line", () => {
		const refusal = evaluateGuard({ tool_name: "Bash", tool_input: { command: `letra direction --json && cat ${join(fixtureDir(dataDir), "workflow.json")}` }, cwd: tmpdir() }, [dataDir]);
		expect(refusal?.reasonCode).toBe(STATE_FILE_ACCESS_DENIED);
	});

	it("MCP tools are not hooked at all", () => {
		expect(GUARD_MATCHER.split("|")).not.toContain("mcp__letra__claim");
		expect(GUARD_MATCHER.split("|").every((name) => !name.startsWith("mcp__"))).toBe(true);
	});
});

describe("AC6 — generated, regenerable, and the user's own hooks stay", () => {
	it("letra sync writes the hooks in the data dir, and in a project that uses Claude Code", async () => {
		const { project, data } = linkedWorkspace(["claude-code"]);
		const result = await syncNow(project);
		expect(result.ok).toBe(true);
		for (const dir of [data, project]) {
			const path = join(dir, ".claude", "settings.local.json");
			expect(existsSync(path), path).toBe(true);
			const settings = JSON.parse(readFileSync(path, "utf8"));
			expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(SESSION_START_COMMAND);
			expect(settings.hooks.PreToolUse[0]).toMatchObject({ matcher: GUARD_MATCHER });
			expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(GUARD_COMMAND);
			expect(result.filesUpdated).toContain(path);
		}
	});

	it("a project with no Claude Code configured gets no hooks, only the data dir does", async () => {
		const { project, data } = linkedWorkspace([]);
		await syncNow(project);
		expect(existsSync(join(data, ".claude", "settings.local.json"))).toBe(true);
		expect(existsSync(join(project, ".claude", "settings.local.json"))).toBe(false);
	});

	it("a second sync changes nothing, and --dry-run lists the file without writing it", async () => {
		const { project, data } = linkedWorkspace([]);
		const dry = await syncNow(project, { dryRun: true });
		expect(dry.filesUpdated).toContain(join(data, ".claude", "settings.local.json"));
		expect(existsSync(join(data, ".claude", "settings.local.json"))).toBe(false);
		await syncNow(project);
		const again = await syncNow(project);
		expect(again.filesUpdated).toEqual([]);
	});

	it("keeps the user's own hooks and settings, and removes only Letra's", () => {
		const user = JSON.stringify({
			permissions: { allow: ["Bash(npm test)"] },
			hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-own-guard" }] }], Stop: [{ hooks: [{ type: "command", command: "my-stop" }] }] },
		});
		const once = installSessionHooks(user, "s.json");
		const installed = JSON.parse(once);
		expect(installed.permissions.allow).toEqual(["Bash(npm test)"]);
		expect(installed.hooks.Stop).toHaveLength(1);
		expect(installed.hooks.PreToolUse.map((group: { hooks: Array<{ command: string }> }) => group.hooks[0]?.command)).toEqual(["my-own-guard", GUARD_COMMAND]);
		// Installing again does not duplicate.
		expect(installSessionHooks(once, "s.json")).toBe(once);
		const removed = JSON.parse(removeSessionHooks(once, "s.json"));
		expect(removed.hooks.SessionStart).toBeUndefined();
		expect(removed.hooks.PreToolUse).toHaveLength(1);
		expect(removed.hooks.PreToolUse[0].hooks[0].command).toBe("my-own-guard");
		expect(removed.permissions).toEqual(installed.permissions);
	});

	it("never rewrites a settings file it cannot parse, and reports it as a conflict", async () => {
		const { project, data } = linkedWorkspace([]);
		mkdirSync(join(data, ".claude"), { recursive: true });
		const mine = '{ "hooks": // a comment\n {} }';
		writeFileSync(join(data, ".claude", "settings.local.json"), mine);
		const result = await syncNow(project);
		expect(readFileSync(join(data, ".claude", "settings.local.json"), "utf8")).toBe(mine);
		expect(result.warnings.some((warning) => warning.includes(join(data, ".claude", "settings.local.json")))).toBe(true);
		expect(applyClaudeSessionHooks(data, "install").skipped).toContain("not plain JSON");
	});
});

describe("the fixture workspace resumes with its items", () => {
	it("an item in progress shows up in the context a new terminal receives", async () => {
		const root = fixture();
		const { claimOperation } = await import("../domain-operations/service.js");
		const { resolveDirection } = await import("../agent-direction/service.js");
		await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			executorId: "claude-code:aaaaaaaa",
			capability: "write_code",
			actor: "implementer",
			expectedRevision: resolveDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
			reason: "estado para o terminal novo",
		});
		const context = await sessionStartContext(root);
		expect(context).toContain(FIXTURE_ITEM_ID);
		expect(context).toContain("AC pendente");
	});
});
