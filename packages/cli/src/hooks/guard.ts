/**
 * ITEM-95 (spec terminal-nasce-com-o-estado): `letra guard`, the PreToolUse hook
 * that keeps an agent from reading or writing the state and identity files of
 * the workspace directly.
 *
 * The state of the work is the direction; `workflow.json`, `runs.json`, the
 * operations log and the identity keys are what the operations protect. An
 * agent that opens them skips the revision, the actor and the audit. The guard
 * refuses that access and says where to go instead.
 *
 * It contains mistakes, not fraud: an agent that deliberately goes around its
 * own tool hooks is out of scope (D5, layer 3 of the ADR holds the real
 * enforcement). It looks at paths, never at the commands Letra itself runs.
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getLetraDir, resolveWorkspaceRoot } from "../workspace/resolver.js";

export const STATE_FILE_ACCESS_DENIED = "STATE_FILE_ACCESS_DENIED";

/** What the guard answers a refused access with (the same shape as a refused operation). */
export interface GuardRefusal {
	outcome: "rejected";
	reasonCode: typeof STATE_FILE_ACCESS_DENIED;
	reason: string;
	nextCommand: string;
	humanRequired: false;
}

/** The PreToolUse payload Claude Code sends on stdin (only what the guard reads). */
export interface GuardInput {
	tool_name?: string;
	tool_input?: Record<string, unknown>;
	cwd?: string;
}

/** Paths below a data dir that only the operations may touch, relative to it. */
const PROTECTED_FILES = ["workflow.json", join("runtime", "runs.json")];
const PROTECTED_DIRS = ["operations", join("identity", "keys")];

const norm = (value: string) => value.replace(/\\/g, "/").toLowerCase();

/** True when `target` is one of the protected files or lies under one of the protected folders of `dataDir`. */
export function isProtectedPath(target: string, dataDir: string): boolean {
	const rel = norm(relative(resolve(dataDir), resolve(target)));
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
	if (PROTECTED_FILES.some((file) => norm(file) === rel)) return true;
	return PROTECTED_DIRS.some((dir) => rel === norm(dir) || rel.startsWith(`${norm(dir)}/`));
}

/** The data dirs whose state files are protected for a session in `cwd`. */
export function protectedDataDirs(cwd: string): string[] {
	const dirs = new Set<string>();
	try {
		const resolution = resolveWorkspaceRoot(cwd);
		dirs.add(resolve(resolution.workspaceDir));
	} catch {
		// Without a workspace the name check below still applies.
	}
	try {
		const local = getLetraDir(cwd);
		if (existsSync(local)) dirs.add(resolve(local));
	} catch {
		// idem
	}
	return [...dirs];
}

/**
 * When the workspace cannot be resolved (the guard itself failed to learn where
 * the data dir is), only the names remain: the guard closes on protected access.
 */
export function isProtectedByName(target: string): boolean {
	const path = norm(target);
	return (
		/(^|\/)workflow\.json$/.test(path) ||
		/(^|\/)runtime\/runs\.json$/.test(path) ||
		/(^|\/)operations\/[^/]+/.test(path) ||
		/(^|\/)identity\/keys(\/|$)/.test(path)
	);
}

const FILE_KEYS = ["file_path", "path", "notebook_path"] as const;

/** A command that is Letra itself: its operations are the way to the state, never a way around it. */
const LETRA_COMMAND = /^(?:\S*[\\/])?letra(?:\.cmd|\.exe|\.ps1)?(?:\s|$)/i;

/**
 * Path-looking tokens of a shell command, without the quotes. A `letra ...`
 * segment is skipped (AC5): its tokens are flags, ids and quoted reasons that
 * may well name `workflow.json` without opening it.
 */
function commandTokens(command: string): string[] {
	return command
		.split(/&&|\|\||[;|\r\n]/)
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0 && !LETRA_COMMAND.test(segment))
		.flatMap((segment) => segment.split(/[\s<>()]+/))
		.map((token) => token.replace(/^["'`]+|["'`]+$/g, ""))
		.filter((token) => token.length > 0 && !token.startsWith("-") && /[\\/.]/.test(token));
}

/** The paths a tool call names. Commands contribute their path-looking tokens. */
export function pathsOf(input: GuardInput): string[] {
	const toolInput = input.tool_input ?? {};
	const paths: string[] = [];
	for (const key of FILE_KEYS) {
		const value = toolInput[key];
		if (typeof value === "string" && value) paths.push(value);
	}
	const pattern = toolInput.pattern;
	if (typeof pattern === "string" && /[\\/]/.test(pattern) && input.tool_name === "Glob") paths.push(pattern);
	const command = toolInput.command;
	if (typeof command === "string" && command) paths.push(...commandTokens(command));
	return paths;
}

function refusal(path: string): GuardRefusal {
	return {
		outcome: "rejected",
		reasonCode: STATE_FILE_ACCESS_DENIED,
		reason: `"${path}" é um arquivo de estado ou de identidade do Letra: ler ou gravar direto pula a revisão, o ator e a auditoria. O estado do trabalho é a direção.`,
		nextCommand: "letra direction --json",
		humanRequired: false,
	};
}

/**
 * Decides one tool call. Returns the refusal, or null to let it run. A call that
 * names no protected path, and every `letra ...` command (whose tokens are
 * flags, ids and quoted reasons), passes.
 */
export function evaluateGuard(input: GuardInput, dirs?: string[]): GuardRefusal | null {
	const cwd = input.cwd && input.cwd.length > 0 ? input.cwd : process.cwd();
	let dataDirs = dirs;
	let known = true;
	if (!dataDirs) {
		try {
			dataDirs = protectedDataDirs(cwd);
		} catch {
			dataDirs = [];
		}
		if (dataDirs.length === 0) known = false;
	}
	for (const raw of pathsOf(input)) {
		const target = isAbsolute(raw) ? raw : join(cwd, raw);
		if (dataDirs.some((dir) => isProtectedPath(target, dir))) return refusal(raw);
		if (!known && isProtectedByName(target)) return refusal(raw);
	}
	return null;
}

/** The PreToolUse answer Claude Code understands: a denial with the refusal as its reason. */
export function guardHookOutput(refusal: GuardRefusal): string {
	return JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: JSON.stringify(refusal),
		},
	});
}

/** The Cursor `beforeShellExecution` payload (only what the guard reads). */
export interface CursorShellInput {
	command?: string;
	cwd?: string;
}

/** Reads a Cursor shell-hook payload the way the guard reads a Claude Code one: as a Bash call. */
export function guardInputFromCursor(input: CursorShellInput): GuardInput {
	return { tool_name: "Bash", tool_input: { command: input.command ?? "" }, ...(input.cwd ? { cwd: input.cwd } : {}) };
}

/** The answer Cursor understands: allow, or deny with the refusal for the person and for the agent. */
export function cursorHookOutput(refusal: GuardRefusal | null): string {
	if (!refusal) return JSON.stringify({ permission: "allow" });
	const text = JSON.stringify(refusal);
	return JSON.stringify({ permission: "deny", user_message: refusal.reason, agent_message: text });
}
