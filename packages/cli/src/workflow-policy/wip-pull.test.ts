import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveActiveFlow } from "../flow-definition/resolve.js";
import { publishSigned } from "../test/publish-signed.js";
import {
	createWorkflowDefinition,
	validateWorkflowContent,
	type WorkflowDefinitionContent,
} from "../workflow-versions/service.js";
import { fixtureDir } from "../test/workspace-fixture.js";

// ITEM-71 AC1: the published definition accepts `wip` and `pull` per stage, rejects
// invalid values with their own reasonCode, and a definition without them stays valid.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function content(stage: Record<string, unknown> = {}): WorkflowDefinitionContent {
	return {
		name: "Pull",
		initialStageId: "ideia",
		stages: [
			{ id: "ideia", zone: "preparation", transitions: [{ target: "pronto", commitment: true }] },
			{ id: "pronto", zone: "ready", transitions: [{ target: "fazer" }] },
			{ id: "fazer", zone: "flow", allow: ["implementer"], transitions: [{ target: "fim" }], ...stage },
			{ id: "fim", zone: "done", final: true },
		],
	} as unknown as WorkflowDefinitionContent;
}

const codes = (stage: Record<string, unknown>) =>
	validateWorkflowContent(content(stage)).errors.map((error) => error.code);

describe("ITEM-71 AC1 — wip and pull in the definition", () => {
	it("a definition with neither is still valid", () => {
		expect(codes({})).not.toContain("WIP_INVALID");
		expect(codes({})).not.toContain("PULL_INVALID");
	});

	it("accepts a positive integer wip and a pull from a ready stage, in each order", () => {
		for (const order of ["rank", "fifo", "downstream-first", undefined]) {
			const found = codes({ wip: 2, pull: { from: "pronto", ...(order ? { order } : {}) } });
			expect(found, String(order)).not.toContain("WIP_INVALID");
			expect(found, String(order)).not.toContain("PULL_INVALID");
			expect(found, String(order)).not.toContain("PULL_FROM_NOT_READY");
			expect(found, String(order)).not.toContain("PULL_ORDER_INVALID");
		}
	});

	it("rejects a wip that is not a positive integer (WIP_INVALID)", () => {
		for (const wip of [0, -1, 1.5, "2", null]) expect(codes({ wip }), JSON.stringify(wip)).toContain("WIP_INVALID");
	});

	it("rejects a pull whose from is not a ready stage (PULL_FROM_NOT_READY)", () => {
		expect(codes({ pull: { from: "ideia" } })).toContain("PULL_FROM_NOT_READY");
		expect(codes({ pull: { from: "nao-existe" } })).toContain("PULL_FROM_NOT_READY");
	});

	it("rejects an unknown order (PULL_ORDER_INVALID) and a malformed pull (PULL_INVALID)", () => {
		expect(codes({ pull: { from: "pronto", order: "random" } })).toContain("PULL_ORDER_INVALID");
		expect(codes({ pull: "pronto" })).toContain("PULL_INVALID");
		expect(codes({ pull: { from: "pronto", extra: 1 } })).toContain("PULL_INVALID");
		expect(codes({ pull: {} })).toContain("PULL_INVALID");
	});

	it("the resolver reads what a published version declares, and nothing when it declares nothing", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-wip-pull-"));
		roots.push(root);
		mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "identity", "local.json"), JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "h", createdAt: "2026-07-04T00:00:00.000Z" }));
		const created = createWorkflowDefinition(root, {
			name: "Pull",
			actor: "human:owner",
			content: content({ wip: 3, pull: { from: "pronto", order: "fifo" } }),
		});
		publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish pull." });
		const stages = resolveActiveFlow(root).flow?.stages ?? [];
		const fazer = stages.find((stage) => stage.id === "fazer");
		expect(fazer?.wip).toBe(3);
		expect(fazer?.pull).toEqual({ from: "pronto", order: "fifo" });
		const other = stages.find((stage) => stage.id === "ideia");
		expect(other?.wip).toBeUndefined();
		expect(other?.pull).toBeUndefined();
	});
});
