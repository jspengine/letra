import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * ITEM-172 AC4: a gate is evaluated in one place. Every path that asks whether a
 * gate opens goes through `GateChecker`, and only it reads what the commands
 * proved. A new caller of the evaluation, or a second reader of the record,
 * fails here (LESSONS L09).
 */
// Reads every source file; a mounted disk takes seconds.
vi.setConfig({ testTimeout: 60_000 });

const SRC = join(import.meta.dirname, "..");
const files = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return files(path);
		return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
const using = (pattern: RegExp) =>
	files(SRC)
		.filter((path) => !relative(SRC, path).startsWith(`test${sep}`))
		.filter((path) => pattern.test(readFileSync(path, "utf8")))
		.map((path) => relative(SRC, path).split(sep).join("/"))
		.sort();

describe("gate evaluation (ITEM-172 AC4)", () => {
	it("the commands' record is evaluated only by GateChecker", () => {
		expect(using(/\bevaluateGateChecks\b/)).toEqual([
			"gate-checks/record.ts",
			"harness/gate-checker.ts",
		]);
	});

	it("the record is read and written only by its operation, the checker and the direction's summary", () => {
		expect(using(/\.gateChecks\b/)).toEqual([
			"agent-direction/service.ts",
			"domain-operations/compact-result.ts",
			"domain-operations/service.ts",
			"harness/gate-checker.ts",
		]);
	});

	it("the paths that ask about a gate ask GateChecker", () => {
		expect(using(/new GateChecker\(/)).toEqual([
			"domain-operations/service.ts",
			"orchestrator/orchestrator.ts",
			"phases/runner.ts",
		]);
	});

	it("the rules a gate can check are decided nowhere else", () => {
		expect(using(/\.check_type\b/)).toEqual([
			"flow-definition/resolve.ts",
			"gate-checks/definition.ts",
			"harness/gate-checker.ts",
			"harness/loader.ts",
		]);
	});
});
