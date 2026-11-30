/**
 * ITEM-73 (spec motor-sem-nomes-de-estagio), AC1: the engine reasons only about
 * what the workflow declares (zone, roles, capabilities, gate, transitions).
 * No production code may decide anything by the id of a stage of the template
 * (backlog, design, code, review, security, done): renaming a stage, or adding
 * one, is only editing and publishing the workflow.
 *
 * What it does not flag: the names of an *activity* (`design`, `implement`,
 * `review`, `gate`: the vocabulary of the request made to an agent, never
 * compared with a stage id), the `zone` values (`done` is a zone, a declared
 * thing), and the templates and tests that define the default flow.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_IDS = ["backlog", "design", "code", "review", "security", "done"] as const;
const IDS = TEMPLATE_IDS.join("|");

/** Files that define the default template or are data about it, not engine logic. */
const TEMPLATE_FILES = [/harness[\\/]default[\\/]/, /templates?[\\/]/];

function productionFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : productionFiles(path);
		if (!/\.(ts|tsx)$/.test(entry.name) || /\.(test|stories)\.tsx?$/.test(entry.name)) return [];
		return TEMPLATE_FILES.some((pattern) => pattern.test(path)) ? [] : [path];
	});
}

/** A comparison of something that names a stage with a template stage id. */
const STAGE_NAME_COMPARISONS = [
	// item.stage === "done", stageId !== "backlog", stage.id === "review", s.id === "security"
	new RegExp(`\\b(?:item\\.stage|stageId|targetStageId|(?:stage|s|st|entry|candidate)\\.id|\\.stage)\\s*(?:===|!==|==|!=)\\s*["'](?:${IDS})["']`),
	// "done" === stage.id
	new RegExp(`["'](?:${IDS})["']\\s*(?:===|!==|==|!=)\\s*(?:item\\.stage|stageId|(?:stage|s)\\.id)`),
	// stage ids in a membership test: ["code", "review"].includes(item.stage)
	new RegExp(`\\[[^\\]]*["'](?:${IDS})["'][^\\]]*\\]\\.includes\\((?:item\\.stage|stageId|(?:stage|s)\\.id)\\)`),
	// switch (item.stage) { case "design": ...
	new RegExp(`case\\s+["'](?:${IDS})["']\\s*:[^\\n]*\\n?[^\\n]*stage`, "i"),
];

export function stageNameComparisons(): Array<{ file: string; line: number; text: string }> {
	const hits: Array<{ file: string; line: number; text: string }> = [];
	for (const file of productionFiles(SRC)) {
		const lines = readFileSync(file, "utf8").split(/\r?\n/);
		lines.forEach((text, index) => {
			if (/^\s*(\/\/|\*|\/\*)/.test(text)) return;
			if (STAGE_NAME_COMPARISONS.some((pattern) => pattern.test(text))) {
				hits.push({ file: relative(SRC, file).replace(/\\/g, "/"), line: index + 1, text: text.trim() });
			}
		});
	}
	return hits;
}

describe("AC1 — no stage name decides anything in the engine", () => {
	it("no production code compares a stage with a template stage id", () => {
		const hits = stageNameComparisons();
		expect(hits.map((hit) => `${hit.file}:${hit.line}  ${hit.text}`)).toEqual([]);
	});

	it("the scan itself catches what it is meant to catch", () => {
		const probes = [
			'if (item.stage === "security") run();',
			'.filter((s) => s.id === "done")',
			'return stageId !== "backlog";',
			'["code", "review"].includes(item.stage)',
		];
		for (const probe of probes) expect(STAGE_NAME_COMPARISONS.some((pattern) => pattern.test(probe)), probe).toBe(true);
	});

	it("and leaves alone the zone values and the activity names", () => {
		const fine = ['if (stage.zone === "done") return;', 'case "design": return objective;', 'const kind = activity === "review";'];
		for (const line of fine) expect(STAGE_NAME_COMPARISONS.some((pattern) => pattern.test(line)), line).toBe(false);
	});
});
