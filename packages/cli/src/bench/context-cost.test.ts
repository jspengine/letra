import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { getLetraDir } from "../workspace/resolver.js";
import { AGENT_PROFILE_TOOLS } from "../mcp/server.js";
import { runBenchCli } from "./cli.js";
import {
	compareReports,
	measureText,
	normalizeRoot,
	REPORT_SCHEMA_VERSION,
	runContextCostBench,
	type ContextCostReport,
} from "./context-cost.js";
import { createBenchFixture } from "./fixture.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

// Each run builds a workspace, publishes a workflow and talks to an MCP server.
const SLOW = 120_000;
const temp: string[] = [];

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "letra-bench-test-"));
	useWorkspaceFixture(dir);
	temp.push(dir);
	return dir;
}

/** Path, size and mtime of every file: equal before and after means nothing was written. */
function treeSignature(root: string): string[] {
	const lines: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else
				lines.push(
					`${relative(root, path)}|${statSync(path).size}|${statSync(path).mtimeMs}`,
				);
		}
	};
	walk(root);
	return lines;
}

let report: ContextCostReport;

beforeAll(async () => {
	report = await runContextCostBench({ mode: "fixture" });
}, SLOW);

afterEach(() => {
	for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("context-cost benchmark", () => {
	it(
		"AC1: the command writes a schemaVersion 1 report to --out and nothing else",
		async () => {
			const base = scratch();
			const result = await runBenchCli(["--out", "reports/context-cost.json"], base);
			expect(result.outPath).toBe(join(base, "reports", "context-cost.json"));
			const written = JSON.parse(
				readFileSync(result.outPath as string, "utf8"),
			) as ContextCostReport;
			expect(written.schemaVersion).toBe(REPORT_SCHEMA_VERSION);
			expect(written.schemaVersion).toBe(1);
			expect(written.mode).toBe("fixture");
			expect(readdirSync(base)).toEqual(["reports"]);
		},
		SLOW,
	);

	it("AC2: direction is measured on both surfaces for workspace, item and run", () => {
		for (const surface of ["cli", "mcp"]) {
			for (const scope of ["workspace", "item", "run"]) {
				const measure = report.measures[`direction.${surface}.${scope}`];
				expect(measure, `direction.${surface}.${scope}`).toBeDefined();
				expect(measure?.bytes).toBeGreaterThan(0);
				expect(measure?.tokens).toBeGreaterThan(0);
			}
		}
		expect(report.detail.skipped).toEqual([]);
	});

	it("AC3: operation responses report the whole body and the repeated nextDirection", () => {
		for (const name of ["claim", "complete_ac", "refusal"]) {
			const whole = report.measures[`operation.${name}`];
			const repeated = report.measures[`operation.${name}.next_direction`];
			expect(whole?.bytes).toBeGreaterThan(0);
			expect(repeated?.bytes).toBeGreaterThan(0);
			// ITEM-92: `operation.<name>` is the compact surface output; the direction
			// is part of the domain result only.
			const domain = report.measures[`operation.${name}.domain`];
			expect(repeated?.bytes).toBeLessThan(domain?.bytes ?? 0);
			expect(whole?.bytes).toBeLessThan(domain?.bytes ?? 0);
		}
		expect(report.detail.operationReasonCodes).toEqual({
			claim: "CLAIM_ACCEPTED",
			complete_ac: "AC_COMPLETED",
			refusal: "CLAIM_REQUIRED",
		});
	});

	it("AC4: tools/list is measured for the agent profile (15 tools) and the full profile (39)", () => {
		// Update both counts on purpose when a tool is added or removed: each tool is context every session pays.
		expect(report.detail.mcpTools).toEqual({ agent: 15, full: 39 });
		expect(report.detail.mcpTools.agent).toBe(AGENT_PROFILE_TOOLS.size);
		expect(report.measures["mcp.tools_list.agent"]?.bytes).toBeGreaterThan(0);
		expect(report.measures["mcp.tools_list.full"]?.bytes).toBeGreaterThan(
			report.measures["mcp.tools_list.agent"]?.bytes ?? 0,
		);
	});

	it("ITEM-47 AC7: the 'unchanged' answer of --since is measured, on the CLI and on MCP, and stays under 200 characters", () => {
		for (const name of ["direction.cli.since_unchanged", "direction.mcp.since_unchanged"]) {
			const measure = report.measures[name];
			expect(measure, name).toBeDefined();
			expect(measure?.bytes, name).toBeLessThan(200);
		}
		// The point of the answer: it is a small fraction of the direction it replaces.
		expect(report.measures["direction.cli.since_unchanged"]?.bytes).toBeLessThan(
			(report.measures["direction.cli.item"]?.bytes ?? 0) / 5,
		);
	});
	it("AC5: workflow size, per-item size, the heaviest item fields and the board payload", () => {
		for (const name of [
			"workflow.total",
			"workflow.item_average",
			"workflow.item_max",
			"board.api_workflow",
		]) {
			expect(report.measures[name]?.bytes, name).toBeGreaterThan(0);
		}
		expect(report.measures["workflow.item_max"]?.bytes).toBeGreaterThanOrEqual(
			report.measures["workflow.item_average"]?.bytes ?? 0,
		);
		expect(report.detail.heaviestItemFields).toHaveLength(3);
		// ITEM-88: the snapshots live in their own files; the heaviest item fields are no longer them.
		const heaviestFields = report.detail.heaviestItemFields.map((entry) => entry.field);
		expect(heaviestFields).not.toContain("securityBaseline");
		expect(heaviestFields).not.toContain("securityReview");
		expect(report.measures["workflow.total"]?.bytes).toBeLessThan(300 * 1024);
		expect(report.measures["board.api_workflow"]?.bytes).toBeLessThan(300 * 1024);
		expect(report.measures["workflow.item_max"]?.bytes).toBeLessThan(15 * 1024);
		expect(report.detail.workflowItems).toBeGreaterThan(0);
	});

	it(
		"AC6: two runs over the fixture give the same report, except for the git revision",
		async () => {
			const again = await runContextCostBench({ mode: "fixture" });
			const strip = (value: ContextCostReport) =>
				JSON.stringify({ ...value, gitRevision: "-" });
			expect(strip(again)).toBe(strip(report));
		},
		SLOW,
	);

	it("AC7: --compare prints 0.0% for equal reports and the change when a measure moves", async () => {
		const base = scratch();
		const before = join(base, "before.json");
		const after = join(base, "after.json");
		writeFileSync(before, JSON.stringify(report));
		writeFileSync(after, JSON.stringify(report));
		const same = (await runBenchCli(["--compare", before, after], base)).text
			.split("\n")
			.slice(1);
		expect(same.length).toBe(Object.keys(report.measures).length);
		for (const line of same) expect(line.endsWith("0.0%"), line).toBe(true);

		const smaller = structuredClone(report);
		const total = smaller.measures["workflow.total"] as { bytes: number; tokens: number };
		total.bytes = Math.floor(total.bytes / 2);
		writeFileSync(after, JSON.stringify(smaller));
		const changed = (await runBenchCli(["--compare", before, after], base)).text;
		expect(changed).toMatch(/workflow\.total\s+\d+\s+\d+\s+-50\.0%/);
	});

	it("AC7: --compare refuses reports of a different schemaVersion", () => {
		const other = { ...structuredClone(report), schemaVersion: 2 };
		expect(() => compareReports(report, other)).toThrow(/SCHEMA_VERSION_MISMATCH/);
	});

	it(
		"AC8: --workspace measures a copy and never writes to the original",
		async () => {
			const folder = createBenchFixture();
			temp.push(folder);
			const workspace = getLetraDir(folder);
			const before = treeSignature(workspace);
			const base = scratch();
			const result = await runBenchCli(
				["--workspace", workspace, "--out", "workspace.json"],
				base,
			);
			expect(treeSignature(workspace)).toEqual(before);
			const measured = JSON.parse(
				readFileSync(result.outPath as string, "utf8"),
			) as ContextCostReport;
			expect(measured.mode).toBe("workspace");
			// Operations are measured on the fixture, so a real workspace report stays comparable.
			expect(measured.measures["operation.claim"]?.bytes).toBeGreaterThan(0);
			expect(measured.measures["workflow.total"]?.bytes).toBeGreaterThan(0);
		},
		SLOW,
	);

	it("keeps the workspace location out of the sizes", () => {
		const root = "C:\\Users\\someone\\AppData\\Local\\Temp\\letra-bench-AbC123";
		const text = JSON.stringify({ root, posix: root.replaceAll("\\", "/") });
		const normalized = normalizeRoot(text, root);
		expect(normalized).not.toContain("someone");
		expect(normalized).toContain("<ROOT>");
		expect(measureText("abcd").tokens).toBe(1);
		expect(measureText("abcde").tokens).toBe(2);
		expect(existsSync(root)).toBe(false);
	});
});
