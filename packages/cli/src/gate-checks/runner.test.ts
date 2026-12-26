import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { redactOutput } from "./redact.js";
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

	it("hides the values of secret variables and terminal colours", () => {
		const env = {
			API_KEY: "abcd-1234",
			DB_PASSWORD: "p@ss.word",
			DEBUG_KEY: "1",
			OTHER: "visible",
		};
		const shown = redactOutput(
			"\u001b[31mabcd-1234\u001b[0m p@ss.word 1 visible",
			folder(),
			env,
		);
		expect(shown).toBe("<oculto> <oculto> 1 visible");
	});
});
