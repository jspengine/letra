import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { inspectWorkspaceIntegrity, normalizedHash } from "./integrity.js";
import { resolveAgentDirection } from "../agent-direction/service.js";
import { fixtureDir } from "../test/workspace-fixture.js";

/** A project folder registered in a workspace; `projection` is the copy `letra sync --mirror` puts in the folder. */
function fixture() {
	const root = join(tmpdir(), `letra-integrity-${randomUUID()}`);
	const data = fixtureDir(root);
	const projection = join(root, ".letra", "workflow.json");
	mkdirSync(join(root, ".letra"), { recursive: true });
	writeFileSync(join(data, "workflow.json"), JSON.stringify({ version: "1", items: [], updatedAt: "one" }));
	return { root, data, projection };
}

describe("workspace integrity", () => {
	it("resolves the workspace of a registered folder and reports resolution metadata", () => {
		const { root, data } = fixture();
		try {
			const report = inspectWorkspaceIntegrity(root);
			expect(report.ok).toBe(true);
			expect(report.resolution).toMatchObject({ workspaceDir: data, mode: "suggested" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("uses the workspace directory in direction metadata", () => {
		const { root, data } = fixture();
		try {
			const direction = resolveAgentDirection(root);
			expect(direction.source).toMatchObject({
				workspaceRoot: data.split("\\").join("/"),
				workspaceDir: data.split("\\").join("/"),
				resolutionMode: "suggested",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("normalizes CRLF and volatile workflow fields before hashing", () => {
		const { root, data, projection } = fixture();
		try {
			writeFileSync(
				projection,
				JSON.stringify({ updatedAt: "two", items: [], version: "1" }).replace(/\n/g, "\r\n"),
			);
			expect(normalizedHash(join(data, "workflow.json"))).toBe(normalizedHash(projection));
			expect(inspectWorkspaceIntegrity(root).drifts).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns actionable drift with stable code and recovery", () => {
		const { root, data, projection } = fixture();
		try {
			writeFileSync(projection, JSON.stringify({ version: "2", items: [] }));
			const drift = inspectWorkspaceIntegrity(root).drifts.find((entry) => entry.code === "WORKSPACE_PROJECTION_DRIFT");
			expect(drift).toMatchObject({
				class: "projection",
				paths: [projection, join(data, "workflow.json")],
			});
			expect(drift?.leftHash).toMatch(/^[a-f0-9]{64}$/);
			expect(drift?.rightHash).toMatch(/^[a-f0-9]{64}$/);
			expect(drift?.recovery).toContain("--dry-run");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
