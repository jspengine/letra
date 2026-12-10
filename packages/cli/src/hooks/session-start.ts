/**
 * ITEM-95: the SessionStart hook. Every new terminal, and every resumed
 * session, starts with the state in its context: `letra resume`, read-only,
 * built from the same files for everyone, so two terminals opened at different
 * times know the same thing.
 *
 * It never blocks the session. If the resume cannot be built the context says
 * so, with the command that diagnoses it.
 */
import { resolve } from "node:path";
import { resolveSessionExecutor } from "../identity/session-executor.js";
import { findAmbiguity, workspaceContext } from "../workspace/entry.js";
import { resolveWorkspaceRoot } from "../workspace/resolver.js";

export const SESSION_START_FAILED = "SESSION_START_RESUME_UNAVAILABLE";

/** The warning that replaces the resume when it cannot be built. */
export function unavailableContext(reason: string): string {
	const detail = reason.replace(/\s+/g, " ").trim().slice(0, 160);
	return `Letra resume indisponível (${SESSION_START_FAILED}): ${detail}. Próximo passo: letra doctor`;
}

/**
 * ITEM-137: the first line of the session says which workspace it is in, where, and how it
 * was decided (explicit, suggested or selected). A folder in several workspaces lists them.
 */
export function workspaceLine(cwd: string): string {
	const ambiguous = findAmbiguity(cwd);
	if (ambiguous) {
		const names = ambiguous.options.map((option) => `${option.name} (${option.id})`).join(", ");
		return `Workspace: indefinido, a pasta pertence a vários: ${names}. Próximo passo: letra open <nome> ou select_workspace.`;
	}
	if (resolveWorkspaceRoot(cwd).type === "none") {
		return `Workspace: indefinido, nenhum workspace para ${resolve(cwd)}. Próximo passo: letra init ou letra open <nome>.`;
	}
	const workspace = workspaceContext(cwd);
	return `Workspace: ${workspace.id ?? "sem id"} em ${workspace.path} · resolution: ${workspace.resolution}`;
}

/** The context to inject for a session started in `cwd`. Never throws. */
export async function sessionStartContext(cwd: string, now = Date.now()): Promise<string> {
	try {
		const { buildResume, renderResume } = await import("../agent-direction/resume.js");
		const executor = resolveSessionExecutor()?.id ?? null;
		return `${workspaceLine(cwd)}
${renderResume(buildResume(resolve(cwd), now, executor))}`;
	} catch (error) {
		const unavailable = unavailableContext(
			error instanceof Error ? error.message : String(error),
		);
		try {
			return `${workspaceLine(cwd)}
${unavailable}`;
		} catch {
			return unavailable;
		}
	}
}

/** The SessionStart answer Claude Code understands: the text goes into the model's context. */
export function sessionStartOutput(context: string): string {
	return JSON.stringify({
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
	});
}
