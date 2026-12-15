import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Workflow } from "../../commands/flow-init.js";
import { createMemoryStore, operationalStore, useOperationalStore } from "../../storage/index.js";
import { getLetraDir } from "../../workspace/resolver.js";
import { missingSpecLinkDetector } from "./missing-spec-link.js";

// ITEM-141 AC9 (review R1, finding 2): the automatic spec links of one scan are
// applied one after the other. Each fix used to serialize the workflow the scan
// had read, so the second fix wrote back the scan's copy and erased the first link.

const roots: string[] = [];
let restore: (() => void) | null = null;

afterEach(() => {
	restore?.();
	restore = null;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(items: Workflow["items"], specs: string[]): string {
	const root = mkdtempSync(join(tmpdir(), "letra-missing-spec-link-"));
	roots.push(root);
	writeFileSync(join(root, "workspace.json"), "{}");
	for (const spec of specs) mkdirSync(join(getLetraDir(root), "specs", spec), { recursive: true });
	restore = useOperationalStore(() => createMemoryStore());
	const workflow = {
		version: "1.0",
		name: "test",
		createdAt: "2026-01-01",
		updatedAt: "2026-01-01",
		stages: [
			{ id: "prep", name: "Prep", zone: "preparation", order: 0 },
			{ id: "active", name: "Active", zone: "doing", order: 1 },
		],
		items,
		tools: [],
	} as unknown as Workflow;
	operationalStore(root).apply({ decide: () => ({ result: null, workflow }) });
	return root;
}

/** Applies a fix the way the diagnostics do: the `after` of the workflow goes back to the store. */
function apply(root: string, fix: { files: { path: string; after: string }[] }): void {
	for (const file of fix.files) {
		const workflow = JSON.parse(file.after) as Workflow;
		operationalStore(root).apply({ decide: () => ({ result: null, workflow }) });
	}
}

function specsOf(root: string): Record<string, string | undefined> {
	return Object.fromEntries(operationalStore(root).read().workflow!.items.map((item) => [item.id, item.spec]));
}

describe("ITEM-141 AC9 — automatic spec links of one scan keep each other", () => {
	it("an exact and a partial match fixed in the same scan both survive", async () => {
		const root = workspace(
			[
				{ id: "ITEM-1", description: "alpha", stage: "active" },
				{ id: "ITEM-2", description: "beta improvements", stage: "active" },
			] as Workflow["items"],
			["alpha", "beta"],
		);

		const results = await missingSpecLinkDetector.run(root);
		expect(results.map((result) => result.id)).toEqual(["missing-spec-link_ITEM-1", "missing-spec-link_ITEM-2"]);
		for (const result of results) apply(root, await result.autoFix!());

		expect(specsOf(root)).toMatchObject({ "ITEM-1": "alpha", "ITEM-2": "beta" });
		expect(Object.keys(operationalStore(root).read().workflow!.specLinks ?? {}).sort()).toEqual(["alpha", "beta"]);
	});

	it("a fix keeps a change committed to another item after the scan", async () => {
		const root = workspace(
			[
				{ id: "ITEM-1", description: "alpha", stage: "active" },
				{ id: "ITEM-3", description: "untouched", stage: "prep" },
			] as Workflow["items"],
			["alpha"],
		);

		const [result] = await missingSpecLinkDetector.run(root);
		operationalStore(root).apply({
			decide(current) {
				current.workflow!.items.find((item) => item.id === "ITEM-3")!.description = "CONCURRENT UPDATE MUST SURVIVE";
				return { result: null, workflow: current.workflow! };
			},
		});
		apply(root, await result!.autoFix!());

		const items = operationalStore(root).read().workflow!.items;
		expect(items.find((item) => item.id === "ITEM-1")!.spec).toBe("alpha");
		expect(items.find((item) => item.id === "ITEM-3")!.description).toBe("CONCURRENT UPDATE MUST SURVIVE");
	});

	it("does nothing when the item got a spec after the scan", async () => {
		const root = workspace([{ id: "ITEM-1", description: "alpha", stage: "active" }] as Workflow["items"], ["alpha"]);

		const [result] = await missingSpecLinkDetector.run(root);
		operationalStore(root).apply({
			decide(current) {
				current.workflow!.items[0]!.spec = "chosen-by-a-person";
				return { result: null, workflow: current.workflow! };
			},
		});
		const fix = await result!.autoFix!();

		expect(fix.files).toEqual([]);
		expect(specsOf(root)["ITEM-1"]).toBe("chosen-by-a-person");
	});
});
