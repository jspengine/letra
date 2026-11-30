/**
 * ITEM-96 (spec executor-por-sessao): every agent session has an executor of its
 * own, derived from the runtime and the id of the session.
 */
import { describe, expect, it } from "vitest";
import { EXECUTOR_ID_PATTERN, presentForSession, resolveSessionExecutor, withSessionExecutor } from "./session-executor.js";

const CLAUDE = { AI_AGENT: "claude-code_2-1-330_agent", CLAUDECODE: "1" };

describe("resolveSessionExecutor", () => {
	it("is the runtime and the first 8 characters of the session id", () => {
		const executor = resolveSessionExecutor({ ...CLAUDE, CLAUDE_CODE_SESSION_ID: "ee258438-1a3d-40ee-8ed9-87791c9ffe5d" });
		expect(executor).toEqual({ id: "claude-code:ee258438", runtime: "claude-code", source: "session" });
	});

	it("two sessions of the same runtime get different executors, and the same session always gets the same one", () => {
		const a = resolveSessionExecutor({ ...CLAUDE, CLAUDE_CODE_SESSION_ID: "aaaaaaaa-0000-0000-0000-000000000000" });
		const b = resolveSessionExecutor({ ...CLAUDE, CLAUDE_CODE_SESSION_ID: "bbbbbbbb-0000-0000-0000-000000000000" });
		expect(a?.id).not.toBe(b?.id);
		expect(resolveSessionExecutor({ ...CLAUDE, CLAUDE_CODE_SESSION_ID: "aaaaaaaa-0000-0000-0000-000000000000" })?.id).toBe(a?.id);
	});

	it("uses the pid of a long-lived process when the environment names no session", () => {
		expect(resolveSessionExecutor(CLAUDE, { pid: 4242 })).toEqual({ id: "claude-code:p4242", runtime: "claude-code", source: "process" });
	});

	it("falls back to the runtime alone, and to the MCP client name when the environment names no runtime", () => {
		expect(resolveSessionExecutor(CLAUDE)).toEqual({ id: "claude-code", runtime: "claude-code", source: "runtime" });
		expect(resolveSessionExecutor({}, { clientName: "Codex-Client", pid: 7 })?.id).toBe("codex-client:p7");
	});

	it("is null for a person at a terminal", () => {
		expect(resolveSessionExecutor({})).toBeNull();
		expect(resolveSessionExecutor({ CLAUDE_CODE_SESSION_ID: "ee258438-1a3d" })).toBeNull();
	});

	it("an explicit LETRA_EXECUTOR_ID wins, but never an invalid or human-looking one", () => {
		expect(resolveSessionExecutor({ ...CLAUDE, LETRA_EXECUTOR_ID: "ci-runner-7" })).toMatchObject({ id: "ci-runner-7", source: "override" });
		expect(resolveSessionExecutor({ ...CLAUDE, LETRA_EXECUTOR_ID: "human:local:abc" })?.source).not.toBe("override");
		expect(resolveSessionExecutor({ ...CLAUDE, LETRA_EXECUTOR_ID: "with space" })?.source).not.toBe("override");
	});

	it("every id it produces is a valid executor id and never starts with human", () => {
		for (const env of [{ ...CLAUDE, CLAUDE_CODE_SESSION_ID: "ee258438-1a3d" }, CLAUDE, { AI_AGENT: "codex" }]) {
			const executor = resolveSessionExecutor(env, { pid: 1 });
			expect(executor?.id).toMatch(EXECUTOR_ID_PATTERN);
			expect(executor?.id.startsWith("human")).toBe(false);
		}
	});
});

describe("withSessionExecutor", () => {
	it("replaces the executor of a suggested command, quoted or not, and leaves the rest alone", () => {
		const command = 'letra operation claim ITEM-1 --actor implementer --executor opencode --capability write_code --expected-revision sha256:abc --reason "Assumir o ITEM-1"';
		const rewritten = withSessionExecutor(command, "claude-code:ee258438");
		expect(rewritten).toBe('letra operation claim ITEM-1 --actor implementer --executor claude-code:ee258438 --capability write_code --expected-revision sha256:abc --reason "Assumir o ITEM-1"');
		expect(withSessionExecutor('letra security review ITEM-1 --executor "x y" --reason "z"', "s:1")).toContain("--executor s:1 ");
	});

	it("returns a command without --executor, an undefined command, or no executor unchanged", () => {
		expect(withSessionExecutor("letra direction --json", "x:1")).toBe("letra direction --json");
		expect(withSessionExecutor(undefined, "x:1")).toBeUndefined();
		expect(withSessionExecutor("letra x --executor opencode", null)).toBe("letra x --executor opencode");
	});
});

describe("presentForSession", () => {
	const direction = {
		revision: "sha256:abc",
		nextCommand: "letra operation claim ITEM-1 --executor opencode --capability write_code",
		commands: [{ command: "letra security review ITEM-1 --executor opencode" }, { command: "letra ac done AC1 --item ITEM-1" }],
		operations: [{ command: "letra security review ITEM-1 --executor opencode" }, {}],
	};

	it("names the session executor in every suggested command and says which one it is, without touching the revision", () => {
		const shown = presentForSession(direction, "claude-code:ee258438");
		expect(shown.executor).toBe("claude-code:ee258438");
		expect(shown.revision).toBe(direction.revision);
		expect(shown.nextCommand).toContain("--executor claude-code:ee258438");
		expect(shown.commands?.[0]?.command).toContain("--executor claude-code:ee258438");
		expect(shown.commands?.[1]?.command).toBe("letra ac done AC1 --item ITEM-1");
		expect(shown.operations?.[0]?.command).toContain("--executor claude-code:ee258438");
		expect(JSON.stringify(shown)).not.toContain("opencode");
		expect(direction.nextCommand).toContain("opencode");
	});

	it("is the same direction for a person at a terminal", () => {
		expect(presentForSession(direction, null)).toBe(direction);
	});
});
