import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPTS = fileURLToPath(
	new URL("../../../../.agents/skills/letra-review/scripts/", import.meta.url),
);

let folder: string;
beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "letra-review-skill-"));
});
afterEach(() => {
	rmSync(folder, { recursive: true, force: true });
});

const finding = (id: string, extra: object = {}) => ({
	id,
	severity: "P2",
	origin: "delivery",
	criterion: "AC1",
	location: "src/a.ts:10",
	scenario: `cenário ${id}`,
	proof: "reproduced",
	evidence: "comando",
	acceptance: "resultado",
	...extra,
});

function stage(name: string, extra: object = {}): void {
	const inventory = [{ location: "src/a.ts:10", what: "regra", result: "ok", why: "teste" }];
	const value = {
		stage: name,
		item: "ITEM-1",
		commit: "abc1234",
		inventory,
		criteria: [],
		findings: [],
		notApplicable: null,
		...extra,
	};
	writeFileSync(join(folder, `${name}.json`), JSON.stringify(value));
}

/** The two stages every review has, for an item without risk unless told otherwise. */
function alwaysStages(main: object = {}): void {
	stage("quality");
	stage("main", {
		criteria: [{ id: "AC1", status: "met" }],
		risk: { applies: false, why: "só texto" },
		...main,
	});
}

function merge() {
	const run = spawnSync(process.execPath, [join(SCRIPTS, "merge.mjs"), folder], {
		encoding: "utf8",
	});
	const verdict = JSON.parse(readFileSync(join(folder, "verdict.json"), "utf8"));
	const report = join(folder, "report.md");
	const valid =
		spawnSync(process.execPath, [join(SCRIPTS, "check-verdict.mjs"), report]).status === 0;
	return { status: run.status, verdict, valid, report: readFileSync(report, "utf8") };
}

describe("letra-review verdict", () => {
	it("approves an item without risk with the two stages every review has", () => {
		alwaysStages();
		expect(merge()).toMatchObject({ status: 0, valid: true, verdict: { verdict: "approved" } });
	});

	it("does not approve a risk item while a risk stage is missing", () => {
		alwaysStages({ risk: { applies: true, why: "grava estado" } });
		stage("state");
		stage("inputs");
		const { status, valid, verdict } = merge();
		expect({ status, valid }).toEqual({ status: 2, valid: true });
		expect(verdict.gaps).toEqual(["interruption: a etapa não foi feita"]);
	});

	it("does not approve when the main stage does not say whether the item is a risk item", () => {
		alwaysStages({ risk: undefined });
		expect(merge()).toMatchObject({ status: 2, valid: true, verdict: { verdict: "blocked" } });
	});

	it("shows a place without full proof to the person, without stopping the item", () => {
		const inventory = [
			{
				location: "src/a.ts:10",
				what: "trava",
				result: "unchecked",
				why: "sem duas máquinas",
			},
		];
		alwaysStages({ inventory });
		const { status, valid, verdict } = merge();
		expect({ status, valid }).toEqual({ status: 0, valid: true });
		expect(verdict.limits).toEqual(["main: src/a.ts:10 (sem duas máquinas)"]);
	});

	it("does not approve a criterion that was not checked", () => {
		alwaysStages({ criteria: [{ id: "AC1", status: "unchecked", reason: "sem acesso" }] });
		expect(merge()).toMatchObject({ status: 2, valid: true, verdict: { verdict: "blocked" } });
	});

	it("turns a defect the base already had into a suggestion", () => {
		alwaysStages({ findings: [finding("F1", { severity: "P1", origin: "existing" })] });
		const { status, valid, verdict } = merge();
		expect({ status, valid }).toEqual({ status: 0, valid: true });
		expect(verdict.findings).toEqual([]);
		expect(verdict.suggestions).toHaveLength(1);
	});

	it("rejects a finding that does not say where the defect came from", () => {
		alwaysStages({ findings: [finding("F1", { origin: undefined })] });
		expect(merge()).toMatchObject({ status: 1, valid: true, verdict: { verdict: "rejected" } });
	});

	it("groups the same criterion in the same file and keeps every scenario", () => {
		alwaysStages({ risk: { applies: true, why: "grava estado" }, findings: [finding("F1")] });
		stage("state", {
			findings: [
				finding("F1", {
					criterion: "AC1; AC2",
					location: "src/a.ts:30",
					scenario: "outro cenário",
				}),
			],
		});
		stage("interruption", { findings: [finding("F1", { criterion: "AC3" })] });
		stage("inputs");
		const { verdict, report } = merge();
		expect(verdict.findings.map((entry: { group: string }) => entry.group)).toEqual([
			"main-F1",
			"main-F1",
			"interruption-F1",
		]);
		expect(report).toContain("cenário F1");
		expect(report).toContain("outro cenário");
	});
});
