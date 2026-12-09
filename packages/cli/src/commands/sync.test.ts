import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { syncMirror } from "./sync.js";
import { fixtureDir } from "../test/workspace-fixture.js";

const roots: string[] = [];
function fixture() {
	const root = join(tmpdir(), `letra-sync-${randomUUID()}`);
	const data = fixtureDir(root);
	writeFileSync(join(data, "workflow.json"), JSON.stringify({ version: "1", items: [] }, null, 2));
	mkdirSync(join(root, ".letra"), { recursive: true });
	roots.push(root);
	return { root, data };
}

afterEach(() => {
	clearWorkspaceCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("sync mirror", () => {
	it("workspace-to-location materializes the projection and reports only changed files", () => {
		const { root, data } = fixture();
		const dry = syncMirror(root, { direction: "workspace-to-location", dryRun: true });
		expect(dry.ok).toBe(true);
		expect(dry.filesUpdated).toEqual([join(join(root, ".letra"), "workflow.json")]);
		expect(existsSync(join(join(root, ".letra"), "workflow.json"))).toBe(false);

		const applied = syncMirror(root, { direction: "workspace-to-location", backup: true });
		expect(applied.code).toBe("WORKSPACE_SYNCED");
		expect(applied.filesUpdated).toEqual([join(join(root, ".letra"), "workflow.json")]);
		expect(readFileSync(join(join(root, ".letra"), "workflow.json"), "utf8")).toBe(readFileSync(join(data, "workflow.json"), "utf8"));
	});

	it("location-to-workspace refuses a substantive projection conflict", () => {
		const { root, data } = fixture();
		writeFileSync(join(join(root, ".letra"), "workflow.json"), JSON.stringify({ version: "2", items: [] }));
		const result = syncMirror(root, { direction: "location-to-workspace" });
		expect(result).toMatchObject({ ok: false, code: "WORKSPACE_SYNC_CONFLICT", filesUpdated: [] });
		expect(JSON.parse(readFileSync(join(data, "workflow.json"), "utf8")).version).toBe("1");
	});
});
