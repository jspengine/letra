import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { outputTail, redactOutput } from "./redact.js";
import { findWindowsProgram, runGateCommand } from "./runner.js";

const folders: string[] = [];
const folder = () => {
	const dir = mkdtempSync(join(tmpdir(), "letra runner-"));
	folders.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of folders.splice(0))
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("ITEM-172 — running one command", () => {
	it("passes each argument as it was declared, with no shell in between", async () => {
		const args = ["a b", "$HOME", "%PATH%", "x & y", '"q"', "*"];
		const run = ["node", "-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...args];
		const outcome = await runGateCommand({ id: "x", run, timeoutSeconds: 30 }, folder());
		expect(outcome.exitCode).toBe(0);
		expect(JSON.parse(outcome.output)).toEqual(args);
	}, 30_000);

	it("never finds a Windows program in the current folder", () => {
		const cwd = folder();
		writeFileSync(join(cwd, "tool.cmd"), "@exit 0\r\n");
		expect(
			findWindowsProgram("tool", cwd, { PATH: ".;;relative", PATHEXT: ".CMD" }),
		).toBeNull();
		if (process.platform === "win32")
			expect(findWindowsProgram("tool", tmpdir(), { Path: cwd, PATHEXT: ".CMD" })).toMatch(
				/tool\.cmd$/i,
			);
	});

	it.runIf(process.platform === "win32")(
		"runs a .cmd with spaces and refuses what cmd.exe would interpret",
		async () => {
			const cwd = folder();
			writeFileSync(join(cwd, "eco tool.cmd"), "@echo [%~1]\r\n@exit /b 4\r\n");
			const run = (arg: string) =>
				runGateCommand(
					{ id: "x", run: [join(cwd, "eco tool.cmd"), arg], timeoutSeconds: 30 },
					cwd,
				);
			expect(await run("com espaço\\")).toMatchObject({ exitCode: 4 });
			expect((await run("dois nomes")).output).toContain("[dois nomes]");
			for (const arg of ["a&calc", "a|b", "%PATH%", 'a"b', "a\nb", "!x!", "a>b"])
				expect(await run(arg), arg).toMatchObject({
					exitCode: null,
					failure: "unavailable",
				});
		},
		30_000,
	);

	/** `leaf.pid` gets the pid of a process that ignores the end of the one that started it. */
	const LEAF = `
const { spawn } = require("node:child_process");
const leaf = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
require("node:fs").writeFileSync("leaf.pid", String(leaf.pid));
leaf.unref();
`;
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	for (const [name, script] of [
		["in a session of its own", `${LEAF}setInterval(() => {}, 1000);`],
		[
			"in a session of its own, started by a process that already ended",
			`require("node:child_process").spawn(process.execPath, ["leaf.cjs"], { stdio: "ignore" });
setInterval(() => {}, 1000);`,
		],
	] as const)
		it(`time limit: ends a process ${name}`, async () => {
			const cwd = folder();
			writeFileSync(join(cwd, "leaf.cjs"), LEAF);
			writeFileSync(join(cwd, "main.cjs"), script);
			const outcome = await runGateCommand(
				{ id: "x", run: ["node", "main.cjs"], timeoutSeconds: 3 },
				cwd,
			);
			expect(outcome).toMatchObject({ exitCode: null, failure: "timeout" });
			const leaf = Number(readFileSync(join(cwd, "leaf.pid"), "utf8"));
			try {
				await vi.waitFor(() => expect(alive(leaf)).toBe(false), { timeout: 5000 });
			} finally {
				if (alive(leaf)) process.kill(leaf, "SIGKILL");
			}
		}, 30_000);

	it("the command sees the caller's environment and gives its own exit code", async () => {
		const env: NodeJS.ProcessEnv = { ...process.env, LETRA_PROBE: "á b" };
		for (const name of Object.keys(env))
			if (name.toUpperCase() === "PSMODULEPATH") delete env[name];
		env.PSModulePath = "as-it-was";
		const print =
			"console.log(JSON.stringify([process.env.LETRA_PROBE, process.env.PSModulePath, process.env.PERL_BADLANG])); process.exit(7)";
		const outcome = await runGateCommand(
			{ id: "x", run: ["node", "-e", print], timeoutSeconds: 30 },
			folder(),
			env,
		);
		expect(outcome.exitCode).toBe(7);
		expect(JSON.parse(outcome.output)).toEqual(["á b", "as-it-was", null]);
	}, 30_000);

	it("hides the values of secret variables and terminal colours", () => {
		const env = {
			API_KEY: "abcd-1234",
			DB_PASSWORD: "p@ss.word",
			DEBUG_KEY: "1",
			SHORT_TOKEN: "abc",
			OTHER: "visible",
		};
		const shown = redactOutput(
			"\u001b[31mabcd-1234\u001b[0m p@ss.word 1 abc visible",
			folder(),
			env,
		);
		expect(shown).toBe("<oculto> <oculto> <oculto> <oculto> visible");
	});

	it("hides secrets that overlap, and a short one never uncovers the personal folder", () => {
		const root = folder();
		expect(redactOutput("abcdef!", root, { A_KEY: "abcd", B_KEY: "cdef" })).toBe("<oculto>!");
		const letter = homedir().at(-1)!;
		expect(redactOutput(`${homedir()} fim`, root, { A_KEY: letter })).toMatch(/^~ /);
	});

	it("a secret or a personal path cut by the kept size leaves no piece behind", async () => {
		const secret = "segredo-16-chars";
		for (const cut of [secret, join(homedir(), "x")]) {
			const env = { ...process.env, PROBE_TOKEN: secret };
			const code = `process.stdout.write(${JSON.stringify(cut)} + " ".repeat(64 * 1024 - 6))`;
			const outcome = await runGateCommand(
				{ id: "x", run: ["node", "-e", code], timeoutSeconds: 30 },
				folder(),
				env,
			);
			expect(outcome.exitCode).toBe(0);
			const tail = outputTail(outcome.output, folder(), env, outcome.truncated);
			expect(["", "<oculto>", "~"]).toContain(tail.replace(/[\\/]x$/, ""));
		}
	}, 30_000);
});
