import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ITEM-11 AC7: the workflow is written only by the modules below.
 *
 * Item and stage state change through domain operations; everything else that
 * writes the workflow has its own reason, recorded here. A new writer fails
 * this test until it is added on purpose, with its reason.
 */
const ALLOWED_WRITERS: Record<string, string> = {
	"domain-operations/service.ts": "the domain operations themselves",
	"domain-operations/passage-transaction.ts": "the passage transaction of the domain operations",
	"domain-operations/orchestrator-gateway.ts":
		"the orchestrator's gateway onto the domain operations",
	"commands/flow-init.ts":
		"defines writeWorkflow/saveWorkflow and updateWorkflowConfig, and bootstraps a new workflow",
	"commands/init.ts": "bootstraps a new workspace",
	"diagnostics/engine.ts": "health auto-fix (stage drift), with a snapshot before the write",
	"commands/flow-serve.ts":
		"webhook delivery status, through updateWorkflowConfig matched by webhook id (ITEM-79); touches no item",
	"commands/focus.ts": "focus.md pointer; removed by ITEM-78",
	"flow-serve/routes/workflow-routes.ts":
		"workspace configuration from the board (name, description, adapters, locations, template), through updateWorkflowConfig (ITEM-79), behind the human session (AC5); stages are refused (AC6)",
	"flow-serve/routes/spec-routes.ts":
		"spec links from the board, through updateWorkflowConfig (ITEM-79), behind the human session (AC5)",
};

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const WRITER_CALL = /\b(?:writeWorkflow|saveWorkflow|updateWorkflowConfig)\(/;
/** A write of a whole workflow object the caller holds. */
const SNAPSHOT_WRITE = /\b(?:writeWorkflow|saveWorkflow)\(/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
}

const relativePath = (path: string) => relative(SRC, path).split(sep).join("/");

describe("workflow writers (ITEM-11 AC7)", () => {
	const writers = sourceFiles(SRC)
		.filter((path) => WRITER_CALL.test(readFileSync(path, "utf8")))
		.map(relativePath)
		.sort();

	it("writes the workflow only from the allowed modules", () => {
		const unexpected = writers.filter((path) => !(path in ALLOWED_WRITERS));
		expect(
			unexpected,
			"new workflow writer: use a domain operation, or add it to ALLOWED_WRITERS with its reason",
		).toEqual([]);
	});

	it("keeps the allow list free of modules that no longer write", () => {
		const stale = Object.keys(ALLOWED_WRITERS).filter((path) => !writers.includes(path));
		expect(stale, "remove these from ALLOWED_WRITERS").toEqual([]);
	});
});

describe("board writes no snapshot (ITEM-79 AC7)", () => {
	// The board loads the workflow before a route reads its body (and before a
	// webhook's fetch). Writing that object back undoes any item change made in
	// between, so these files write only through updateWorkflowConfig, which
	// re-reads under the lock and applies the route's field.
	const boardFiles = [
		...sourceFiles(join(SRC, "flow-serve", "routes")),
		join(SRC, "commands", "flow-serve.ts"),
	];

	it("no board route nor flow-serve.ts calls writeWorkflow or saveWorkflow", () => {
		const offenders = boardFiles
			.filter((path) => SNAPSHOT_WRITE.test(readFileSync(path, "utf8")))
			.map(relativePath);
		expect(offenders, "write through updateWorkflowConfig instead").toEqual([]);
	});

	it("the board's configuration writers go through updateWorkflowConfig", () => {
		for (const file of [
			"commands/flow-serve.ts",
			"flow-serve/routes/workflow-routes.ts",
			"flow-serve/routes/spec-routes.ts",
		])
			expect(readFileSync(join(SRC, file), "utf8"), file).toMatch(/\bupdateWorkflowConfig\(/);
	});
});
