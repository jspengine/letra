/**
 * ITEM-172: runs one declared command in a checkout and reports how it ended.
 * The command is a list: Letra never builds a shell line from it. The one
 * exception is a Windows `.cmd`/`.bat` (npm is one), which Node only starts
 * through cmd.exe; arguments cmd.exe would interpret are refused there.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ResolvedGateCommand } from "@letra/types";

export type GateCommandFailure = "timeout" | "unavailable" | "signal";

export interface CommandOutcome {
	exitCode: number | null;
	/** Why there is no exit code. */
	failure?: GateCommandFailure;
	durationMs: number;
	/** Raw end of the output, before redaction. */
	output: string;
}

const KEPT_OUTPUT = 64 * 1024;
/** How long the pipes may stay open after the process ended (a background child can hold them). */
const DRAIN_MS = 1000;
const KILL_WAIT_MS = 5000;
const CMD_INTERPRETED = /[&|<>^%!"\r\n]/;

interface Invocation {
	file: string;
	args: string[];
	verbatim?: boolean;
}

function isFile(path: string): boolean {
	try {
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Windows program lookup: PATH and PATHEXT, never the current folder. */
export function findWindowsProgram(
	program: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
): string | null {
	const variable = (name: string) =>
		env[Object.keys(env).find((key) => key.toUpperCase() === name) ?? name] ?? "";
	const known = (variable("PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
	const names = known.some(
		(extension) => extension.toLowerCase() === extname(program).toLowerCase(),
	)
		? [program]
		: known.map((extension) => `${program}${extension}`);
	const folders = /[\\/]/.test(program)
		? [cwd]
		: variable("PATH")
				.split(";")
				.map((entry) => entry.replace(/^"|"$/g, ""))
				.filter((entry) => isAbsolute(entry));
	for (const folder of folders)
		for (const name of names) {
			const candidate = isAbsolute(name) ? name : join(folder, name);
			if (isFile(candidate)) return resolve(candidate);
		}
	return null;
}

function windowsInvocation(
	command: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): Invocation | string {
	const [program, ...args] = command as [string, ...string[]];
	const file = findWindowsProgram(program, cwd, env);
	if (!file) return `O programa "${program}" não foi encontrado no PATH.`;
	if (!/\.(cmd|bat)$/i.test(file)) return { file, args };
	if ([file, ...args].some((part) => CMD_INTERPRETED.test(part)))
		return `"${program}" é um arquivo .cmd no Windows, e um dos argumentos tem um caractere que o cmd.exe interpreta (& | < > ^ % ! " ou quebra de linha).`;
	const quote = (part: string) => `"${part.replace(/(\\+)$/, "$1$1")}"`;
	return {
		file: env.ComSpec ?? env.COMSPEC ?? "cmd.exe",
		args: ["/d", "/s", "/c", `"${[file, ...args].map(quote).join(" ")}"`],
		verbatim: true,
	};
}

/** Ends the process this module started and everything below it; nothing else. */
function killTree(child: ChildProcess): void {
	if (!child.pid) return;
	if (process.platform === "win32") {
		if (child.exitCode !== null || child.signalCode !== null) return;
		spawnSync(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
			["/PID", String(child.pid), "/T", "/F"],
			{ stdio: "ignore", windowsHide: true },
		);
		return;
	}
	try {
		// The child leads its own process group (`detached`), so the group is only its tree.
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// The group already ended.
	}
}

export function runGateCommand(
	command: ResolvedGateCommand,
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<CommandOutcome> {
	const startedAt = Date.now();
	const unavailable = (output: string): CommandOutcome => ({
		exitCode: null,
		failure: "unavailable",
		durationMs: Date.now() - startedAt,
		output,
	});
	const [program, ...rest] = command.run as [string, ...string[]];
	const invocation =
		process.platform === "win32"
			? windowsInvocation(command.run, cwd, env)
			: { file: program, args: rest };
	if (typeof invocation === "string") return Promise.resolve(unavailable(invocation));

	return new Promise((finish) => {
		let output = "";
		let timedOut = false;
		let settled = false;
		let drain: NodeJS.Timeout | undefined;
		let child: ChildProcess;
		try {
			child = spawn(invocation.file, invocation.args, {
				cwd,
				env,
				detached: process.platform !== "win32",
				windowsHide: true,
				windowsVerbatimArguments: "verbatim" in invocation && invocation.verbatim === true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			finish(unavailable((error as Error).message));
			return;
		}

		// Ctrl+C on the CLI, or the server stopping, must not leave the command running.
		const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
		const onSignal = (signal: NodeJS.Signals) => {
			killTree(child);
			release();
			process.kill(process.pid, signal);
		};
		const onExit = () => killTree(child);
		const release = () => {
			for (const signal of signals) process.removeListener(signal, onSignal);
			process.removeListener("exit", onExit);
		};
		for (const signal of signals) process.once(signal, onSignal);
		process.once("exit", onExit);

		const settle = (outcome: Omit<CommandOutcome, "durationMs" | "output">) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (drain) clearTimeout(drain);
			release();
			child.stdout?.destroy();
			child.stderr?.destroy();
			finish({ ...outcome, durationMs: Date.now() - startedAt, output });
		};
		const ended = () => {
			if (timedOut) settle({ exitCode: null, failure: "timeout" });
			else if (child.exitCode === null) settle({ exitCode: null, failure: "signal" });
			else settle({ exitCode: child.exitCode });
		};
		for (const stream of [child.stdout, child.stderr]) {
			const decoder = new StringDecoder("utf8");
			stream?.on("data", (chunk: Buffer) => {
				output = (output + decoder.write(chunk)).slice(-KEPT_OUTPUT);
			});
		}
		const timer = setTimeout(() => {
			timedOut = true;
			killTree(child);
			drain = setTimeout(ended, KILL_WAIT_MS);
		}, command.timeoutSeconds * 1000);
		child.once("error", (error) => {
			if (child.pid) return;
			output = error.message;
			settle({ exitCode: null, failure: "unavailable" });
		});
		child.once("exit", () => {
			if (drain) clearTimeout(drain);
			drain = setTimeout(ended, DRAIN_MS);
		});
		child.once("close", ended);
	});
}
