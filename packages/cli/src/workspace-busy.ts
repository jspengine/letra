/**
 * ITEM-58 AC3: a busy workspace lock that escapes as an exception must still
 * reach the caller as a refusal (JSON, exit 1) with the command to repeat,
 * instead of killing the process with a stack trace and no answer.
 */
import { WriteOutsideWorkspaceError } from "./write-gate/index.js";

export const WORKSPACE_BUSY_ERROR = "WORKSPACE_TRANSACTION_BUSY";

/** The refusal printed for a write the gate refused (ITEM-139 AC5). */
export function writeOutsideRefusal(error: WriteOutsideWorkspaceError): Record<string, unknown> {
	return {
		outcome: "rejected",
		reasonCode: error.code,
		reason: error.message,
		requestedPath: error.requestedPath,
		realPath: error.realPath,
		allowedRoots: error.allowedRoots,
		humanRequired: true,
	};
}

/** Quotes an argument so the repeated command survives bash and PowerShell. */
function quoteArg(arg: string): string {
	return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/["`$\\]/g, "")}"`;
}

/** The refusal printed for a busy workspace, repeating the same command. */
export function workspaceBusyRefusal(argv: readonly string[]): Record<string, unknown> {
	return {
		outcome: "rejected",
		reasonCode: "WORKSPACE_BUSY",
		reason: "O workspace está ocupado por outra operação (por exemplo o board gravando); nada foi alterado. Repita o comando.",
		nextCommand: ["letra", ...argv.map(quoteArg)].join(" "),
		humanRequired: false,
	};
}

export function isWorkspaceBusyError(error: unknown): boolean {
	return error instanceof Error && error.message === WORKSPACE_BUSY_ERROR;
}

/**
 * Installs the process-level handler. Other errors keep Node's default outcome
 * (stack on stderr, exit 1): rethrowing from an `uncaughtException` handler
 * would make Node exit with code 7 instead.
 */
export function installWorkspaceBusyHandler(argv: readonly string[] = process.argv.slice(2)): void {
	const handle = (error: unknown) => {
		// ITEM-139 AC5: the write gate's refusal is an answer, not a crash: the message says
		// what was asked, where it lands and what is allowed, without a stack trace.
		if (error instanceof WriteOutsideWorkspaceError) {
			if (argv.includes("--json")) process.stdout.write(`${JSON.stringify(writeOutsideRefusal(error), null, 2)}\n`);
			console.error(error.message);
			process.exit(1);
		}
		if (!isWorkspaceBusyError(error)) {
			console.error(error);
			process.exit(1);
		}
		process.stdout.write(`${JSON.stringify(workspaceBusyRefusal(argv), null, 2)}\n`);
		process.exit(1);
	};
	process.on("uncaughtException", handle);
	process.on("unhandledRejection", handle);
}
