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
	"commands/flow-init.ts": "defines writeWorkflow/saveWorkflow and bootstraps a new workflow",
	"commands/init.ts": "bootstraps a new workspace",
	"diagnostics/engine.ts": "health auto-fix (stage drift), with a snapshot before the write",
	"commands/flow-serve.ts": "webhook delivery status; touches no item",
	"commands/focus.ts": "focus.md pointer; removed by ITEM-78",
	"flow-serve/routes/workflow-routes.ts":
		"workspace configuration from the board (name, description, adapters, locations, template), behind the human session (AC5); stages are refused (AC6)",
	"flow-serve/routes/spec-routes.ts":
		"spec files and their links from the board, behind the human session (AC5)",
};

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const WRITER_CALL = /\b(?:writeWorkflow|saveWorkflow)\(/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
}

describe("workflow writers (ITEM-11 AC7)", () => {
	const writers = sourceFiles(SRC)
		.filter((path) => WRITER_CALL.test(readFileSync(path, "utf8")))
		.map((path) => relative(SRC, path).split(sep).join("/"))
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
