import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compareReports, runContextCostBench, type ContextCostReport } from "./context-cost.js";

/**
 * Argument handling of `npm run bench:context` (ITEM-49a), kept apart from the
 * entry point so tests can drive it without a subprocess.
 *
 *   --out <file>                  where to write the report (default reports/context-cost.json)
 *   --workspace <dir> [--item id] measure a copy of a real workspace instead of the fixture
 *   --compare <before> <after>    print the change per measure and write nothing
 *
 * Relative paths resolve against `base`, the directory the user typed the command in.
 */

function flag(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
	return value;
}

function readReport(base: string, path: string): ContextCostReport {
	return JSON.parse(readFileSync(resolve(base, path), "utf8")) as ContextCostReport;
}

export interface BenchCliResult {
	text: string;
	/** Set when a report file was written. */
	outPath?: string;
}

export async function runBenchCli(args: string[], base: string): Promise<BenchCliResult> {
	const compareIndex = args.indexOf("--compare");
	if (compareIndex !== -1) {
		const [before, after] = [args[compareIndex + 1], args[compareIndex + 2]];
		if (!before || !after)
			throw new Error(
				"--compare requires two report paths: --compare <before.json> <after.json>",
			);
		return { text: compareReports(readReport(base, before), readReport(base, after)) };
	}

	const workspace = flag(args, "--workspace");
	const outPath = resolve(base, flag(args, "--out") ?? "reports/context-cost.json");
	const report = await runContextCostBench(
		workspace
			? {
					mode: "workspace",
					workspacePath: resolve(base, workspace),
					itemId: flag(args, "--item"),
				}
			: { mode: "fixture" },
	);
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
	return {
		text: `context-cost: ${Object.keys(report.measures).length} measures (${report.mode}) -> ${outPath}`,
		outPath,
	};
}
