import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureDir } from "../test/workspace-fixture.js";

describe("focus command (removed by ITEM-78)", () => {
	let tmpDir: string;
	let originalCwd: string;
	let restoreStderr: () => void;
	let readStderr: () => string;

	beforeEach(() => {
		tmpDir = join(tmpdir(), `letra-focus-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		originalCwd = process.cwd();
		mkdirSync(join(fixtureDir(tmpDir), "specs", "auth"), { recursive: true });
		writeFileSync(join(fixtureDir(tmpDir), "specs", "auth", "spec.md"), "# Spec: Auth\n\n## Outcome\nUser authentication flow.\n");
		process.chdir(tmpDir);
		process.exitCode = undefined;
		const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		restoreStderr = () => spy.mockRestore();
		readStderr = () => spy.mock.calls.map((call) => String(call[0])).join("");
	});

	afterEach(() => {
		restoreStderr();
		process.exitCode = undefined;
		process.chdir(originalCwd);
		if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
	});

	async function run(args: string[]) {
		const { default: focusCommand } = await import("./focus.js");
		await focusCommand().parseAsync(["node", "test", ...args]);
		return readStderr();
	}

	it("refuses with FOCUS_COMMAND_REMOVED and points to the direction of the item", async () => {
		const output = await run(["auth"]);
		expect(output).toContain("FOCUS_COMMAND_REMOVED");
		expect(output).toContain("letra direction --item <ITEM-ID> --json");
		expect(process.exitCode).toBe(1);
	});

	it("does not create focus.md, with or without a spec", async () => {
		await run(["auth"]);
		await run([]);
		expect(existsSync(join(fixtureDir(tmpDir), "focus.md"))).toBe(false);
	});

	it("accepts the old flags without a parse error and still refuses", async () => {
		for (const args of [["auth", "--claim"], ["--clear"]]) {
			process.exitCode = undefined;
			const output = await run(args);
			expect(output).toContain("FOCUS_COMMAND_REMOVED");
			expect(process.exitCode).toBe(1);
		}
	});
});