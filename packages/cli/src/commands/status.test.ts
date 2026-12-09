import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { status } from "./status.js";

describe("status", () => {
	let root: string;

	beforeEach(() => {
		root = join(tmpdir(), `letra-status-${Date.now()}`);
		mkdirSync(root, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (existsSync(root)) rmSync(root, { recursive: true, force: true });
	});

	it("lists the workspaces and ignores any manifest in the folder", async () => {
		writeFileSync(join(root, "letra.manifest.json"), JSON.stringify({ workspaceId: "workspace-test" }));
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		await status(root);

		const output = log.mock.calls.flat().join("\n");
		expect(output).toContain("Workspaces Disponíveis");
		expect(output).not.toContain("workspace-test");
	});
});
