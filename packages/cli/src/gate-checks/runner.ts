/**
 * ITEM-172: runs one declared command in a checkout and reports how it ended.
 * The command is a list: Letra never builds a shell line from it. The one
 * exception is a Windows `.cmd`/`.bat` (npm is one), which Node only starts
 * through cmd.exe; arguments cmd.exe would interpret are refused there.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ResolvedGateCommand } from "@letra/types";
import { killTree, posixLaunch, type WindowsCommand, windowsLaunch } from "./containment.js";

export type GateCommandFailure = "timeout" | "unavailable" | "signal";

export interface CommandOutcome {
	exitCode: number | null;
	/** Why there is no exit code. */
	failure?: GateCommandFailure;
	durationMs: number;
	/** Raw end of the output, before redaction. */
	output: string;
	/** True when `output` starts in the middle of what the command printed. */
	truncated: boolean;
}

const KEPT_OUTPUT = 64 * 1024;
/** How long the pipes may stay open after the process ended (a background child can hold them). */
const DRAIN_MS = 1000;
const KILL_WAIT_MS = 5000;
/** For the containment to be ready. The time limit of the command starts after it. */
const START_MS = 60_000;
const CMD_INTERPRETED = /[&|<>^%!"\r\n]/;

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
): WindowsCommand | string {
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
		truncated: false,
	});
	const ready = randomUUID();
	const found =
		process.platform === "win32"
			? windowsInvocation(command.run, cwd, env)
			: posixLaunch(command.run, cwd, env, ready);
	if (typeof found === "string") return Promise.resolve(unavailable(found));
	const launch = "options" in found ? found : windowsLaunch(found, env, ready);

	return new Promise((finish) => {
		let output = "";
		let truncated = false;
		/** What came before the command started; null once it has. */
		let preamble: string | null = launch.ready ? "" : null;
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let settled = false;
		let drain: NodeJS.Timeout | undefined;
		let child: ChildProcess;
		try {
			child = spawn(launch.file, launch.args, {
				cwd,
				env,
				...launch.options,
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

		const settle = (outcome: Pick<CommandOutcome, "exitCode" | "failure">) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (drain) clearTimeout(drain);
			release();
			child.stdout?.destroy();
			child.stderr?.destroy();
			finish({ ...outcome, durationMs: Date.now() - startedAt, output, truncated });
		};
		const ended = () => {
			if (preamble !== null) {
				output = preamble.split(ready).join("").trim() || output;
				settle({ exitCode: null, failure: "unavailable" });
			}
			// It may have ended by itself just before the time limit.
			else if (timedOut && child.exitCode === null)
				settle({ exitCode: null, failure: "timeout" });
			else if (child.exitCode === null) settle({ exitCode: null, failure: "signal" });
			else settle({ exitCode: child.exitCode });
		};
		const limit = (ms: number) => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				killTree(child);
				drain = setTimeout(ended, KILL_WAIT_MS);
			}, ms);
		};
		limit(preamble === null ? command.timeoutSeconds * 1000 : START_MS);
		const keep = (text: string) => {
			truncated ||= output.length + text.length > KEPT_OUTPUT;
			output = (output + text).slice(-KEPT_OUTPUT);
		};
		for (const stream of [child.stdout, child.stderr]) {
			const decoder = new StringDecoder("utf8");
			stream?.on("data", (chunk: Buffer) => {
				const text = decoder.write(chunk);
				if (preamble === null || stream !== child.stdout) return keep(text);
				preamble += text;
				const line = `${ready}\n`;
				if (!preamble.startsWith(line)) return;
				const rest = preamble.slice(line.length);
				preamble = null;
				limit(command.timeoutSeconds * 1000);
				keep(rest);
			});
		}
		child.once("error", (error) => {
			if (child.pid) return;
			preamble = null;
			output = error.message;
			settle({ exitCode: null, failure: "unavailable" });
		});
		child.once("exit", () => {
			// From here on there is nothing of the command's to end by time.
			clearTimeout(timer);
			if (drain) clearTimeout(drain);
			drain = setTimeout(ended, DRAIN_MS);
		});
		child.once("close", ended);
	});
}
