/**
 * ITEM-140 AC1: operations, direction, board, hooks and `letra resume` read and
 * write the operational state through the store interface (`storage/index.ts`),
 * never through its files.
 *
 * A caller module fails this test when it imports the file adapter
 * (`storage/files/...`) or names a state file as a path (`"workflow.json"`,
 * `"runs.json"`, `"idempotency.json"`, `"session-log.json"`), or a folder of
 * the orchestrator's former private state (`"locks"`, `"handoffs"`: claims and
 * handoffs live in the item, in the store; ITEM-140 AC6). The exceptions below
 * name the file without reading or writing it, each with its reason.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/**
 * The callers of AC1: operations, direction, board, hooks, resume (plus MCP, the
 * operations' other door, inspect/export of AC4, and the board's orchestrator, AC6).
 */
const CALLER_DIRS = [
	"domain-operations",
	"agent-direction",
	"flow-serve",
	"hooks",
	"mcp",
	"orchestrator",
];
const CALLER_FILES = [
	"commands/operation.ts",
	"commands/direction.ts",
	"commands/flow-serve.ts",
	"commands/flow-board.ts",
	"commands/hook.ts",
	"commands/resume.ts",
	"commands/inspect.ts",
	"commands/flow-export-import.ts",
];

const ALLOWED: Record<string, string> = {
	"hooks/guard.ts":
		"the PreToolUse guard refuses an agent's direct access to the state files; it compares paths and reads none",
	"flow-serve/automation-runtime.ts":
		"the board watches the workflow file to be told of a change and then reads through the store; the watch reads nothing",
	"flow-serve/workspace.ts":
		"the setup plan shows the workflow file a setup would create in a folder that has no workspace yet",
};

const FILE_ADAPTER_IMPORT = /from\s+["'][^"']*storage\/files\/[^"']*["']/;
const STATE_FILE_LITERAL = /["'](?:workflow|runs|idempotency|session-log)\.json["']/;
/** The orchestrator's former claim locks and handoff queue, as a path segment. */
const ORCHESTRATOR_STATE_LITERAL = /["'](?:locks|handoffs)(?:["']|\/)/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
}

const rel = (path: string) => relative(SRC, path).split(sep).join("/");

function callers(): string[] {
	return [
		...CALLER_DIRS.flatMap((dir) => sourceFiles(join(SRC, dir))),
		...CALLER_FILES.map((file) => join(SRC, file)),
	];
}

function stateAccessOffenses(source: string): string[] {
	const offenses: string[] = [];
	source.split("\n").forEach((line, index) => {
		if (FILE_ADAPTER_IMPORT.test(line)) offenses.push(`${index + 1}: imports the file adapter`);
		if (STATE_FILE_LITERAL.test(line)) offenses.push(`${index + 1}: names a state file`);
		if (ORCHESTRATOR_STATE_LITERAL.test(line))
			offenses.push(`${index + 1}: names the orchestrator's former locks/handoffs state`);
	});
	return offenses;
}

describe("state through the store interface (ITEM-140 AC1)", () => {
	it("no caller module reads or writes the state files directly", () => {
		const offenders = callers()
			.filter((path) => !(rel(path) in ALLOWED))
			.flatMap((path) =>
				stateAccessOffenses(readFileSync(path, "utf8")).map(
					(offense) => `${rel(path)}:${offense}`,
				),
			);
		expect(
			offenders,
			"read and write the state through operationalStore() (storage/index.ts)",
		).toEqual([]);
	});

	it("keeps the exceptions to modules that still name a state file", () => {
		const stale = Object.keys(ALLOWED).filter(
			(path) => stateAccessOffenses(readFileSync(join(SRC, path), "utf8")).length === 0,
		);
		expect(stale, "remove these from ALLOWED").toEqual([]);
	});

	it("catches the two ways around the interface", () => {
		expect(
			stateAccessOffenses('const path = join(getLetraDir(root), "workflow.json");'),
		).toHaveLength(1);
		expect(stateAccessOffenses('const runs = join(dir, "runtime", "runs.json");')).toHaveLength(
			1,
		);
		expect(
			stateAccessOffenses(
				'import { commitWorkspaceTransaction } from "../storage/files/workspace-transaction.js";',
			),
		).toHaveLength(1);
		expect(
			stateAccessOffenses(
				"const workflow = loadWorkflow(root); // reads workflow.json through the store",
			),
		).toEqual([]);
		expect(
			stateAccessOffenses('import { operationalStore } from "../storage/index.js";'),
		).toEqual([]);
	});

	it("catches the orchestrator's former private state (ITEM-140 AC6)", () => {
		expect(stateAccessOffenses('return join(getLetraDir(this.root), "locks");')).toHaveLength(
			1,
		);
		expect(stateAccessOffenses("const dir = join(root, 'handoffs');")).toHaveLength(1);
		expect(
			stateAccessOffenses('const path = join(letraDir, "locks/ITEM-1.lock");'),
		).toHaveLength(1);
		expect(stateAccessOffenses("// the former `locks/<item>.lock` files")).toEqual([]);
		expect(stateAccessOffenses('const reason = "Item already claimed";')).toEqual([]);
	});

	it("covers the board's orchestrator", () => {
		expect(callers().map(rel)).toContain("orchestrator/orchestrator.ts");
	});
});
