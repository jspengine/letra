/**
 * ITEM-96 (spec executor-por-sessao): the `executorId` of the agent session that
 * is talking to Letra.
 *
 * A claim, a heartbeat and a handoff name an executor. When every session of the
 * same runtime uses a fixed name (the workflow's `preferredExecutor`), two
 * sessions of one runtime share one identity: their claims and heartbeats mix.
 * This id is derived, never typed, from what the runtime already gives the
 * process: the runtime (ITEM-51) and the id of the session.
 *
 * It is a name for the session, not an identity of a person: it never starts
 * with `human`, and the actor rules (ITEM-51, D3.1) are untouched.
 */
import { type AgentEnv, detectAgentRuntime } from "./agent-runtime.js";
import { executorForClientName } from "./executor-ids.js";

export type SessionExecutorSource = "override" | "session" | "process" | "runtime";

export interface SessionExecutor {
	/** What goes after `--executor` and in `executorId`. */
	id: string;
	runtime: string;
	source: SessionExecutorSource;
}

/** Variables an agent runtime sets to the id of its session, in precedence order. */
const SESSION_VARIABLES = [
	"LETRA_SESSION_ID",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"CODEX_SESSION_ID",
	"OPENCODE_SESSION_ID",
	"CURSOR_SESSION_ID",
] as const;

/** A name the CLI and the audit log accept as an executor id. */
export const EXECUTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/;

/** How much of the session id the executor carries: enough to tell sessions apart, short enough to read. */
const SESSION_PREFIX = 8;

function clean(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function sessionToken(value: string): string | undefined {
	const token = value.replace(/[^A-Za-z0-9]/g, "").slice(0, SESSION_PREFIX).toLowerCase();
	return token.length >= 4 ? token : undefined;
}

function runtimeName(clientName: string | undefined): string | undefined {
	// ITEM-105: a client the registry knows (VS Code Copilot reports "Visual Studio Code") gets its executor id.
	const known = executorForClientName(clientName);
	if (known) return known;
	const name = clientName?.trim().toLowerCase().match(/^[a-z0-9][a-z0-9-]*/)?.[0];
	return name || undefined;
}

export interface SessionExecutorOptions {
	/** The pid of a long-lived process (the MCP server) when the environment names no session. */
	pid?: number;
	/** The client name an MCP client sent on initialize, when the environment does not name the runtime. */
	clientName?: string;
}

/**
 * The executor of this session, or null when no agent runtime is detected (a
 * person at a terminal has no executor). An explicit `LETRA_EXECUTOR_ID` wins.
 */
export function resolveSessionExecutor(
	env: AgentEnv = process.env,
	options: SessionExecutorOptions = {},
): SessionExecutor | null {
	const override = clean(env.LETRA_EXECUTOR_ID);
	const runtime = detectAgentRuntime(env) ?? runtimeName(options.clientName);
	if (override && EXECUTOR_ID_PATTERN.test(override) && !override.toLowerCase().startsWith("human")) {
		return { id: override, runtime: runtime ?? "agent", source: "override" };
	}
	if (!runtime) return null;
	for (const variable of SESSION_VARIABLES) {
		const value = clean(env[variable]);
		const token = value ? sessionToken(value) : undefined;
		if (token) return { id: `${runtime}:${token}`, runtime, source: "session" };
	}
	if (options.pid !== undefined) return { id: `${runtime}:p${options.pid}`, runtime, source: "process" };
	return { id: runtime, runtime, source: "runtime" };
}

/**
 * Puts the session's executor in a command Letra suggested: `--executor <x>`
 * becomes `--executor <session id>`. The sealed direction keeps the stage's
 * preferred executor (so its revision does not depend on who asks); the surfaces
 * print this form. A command with no `--executor` is returned as it is.
 */
export function withSessionExecutor<T extends string | undefined | null>(command: T, executorId: string | null | undefined): T {
	if (typeof command !== "string" || !executorId) return command;
	return command.replace(/(--executor )("[^"]*"|\S+)/g, `$1${executorId}`) as T;
}

/** The commands a direction suggests, which may name the stage's preferred executor. */
interface SuggestsCommands {
	nextCommand?: string;
	commands?: Array<{ command: string }>;
	operations?: Array<{ command?: string }>;
}

/**
 * A direction as one session reads it: its suggested commands name this
 * session's executor, and `executor` says which one. Only the printed copy
 * changes; the sealed direction (and its revision) is the same for everyone.
 * Without an executor (a person at a terminal) the direction is returned as it is.
 */
export function presentForSession<T extends SuggestsCommands>(direction: T, executorId: string | null | undefined): T & { executor?: string } {
	if (!executorId) return direction;
	return {
		...direction,
		executor: executorId,
		...(direction.nextCommand !== undefined ? { nextCommand: withSessionExecutor(direction.nextCommand, executorId) } : {}),
		...(direction.commands ? { commands: direction.commands.map((entry) => ({ ...entry, command: withSessionExecutor(entry.command, executorId) })) } : {}),
		...(direction.operations ? { operations: direction.operations.map((entry) => (entry.command ? { ...entry, command: withSessionExecutor(entry.command, executorId) } : entry)) } : {}),
	};
}