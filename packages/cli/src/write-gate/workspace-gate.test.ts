import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";
import { WriteOutsideWorkspaceError } from "./index.js";
import { writeGateFor, writeGateForNewWorkspace, writeGateForWorkspace } from "./workspace.js";

const scratch: string[] = [];

function tempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	scratch.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the gate of a workspace (ITEM-139 AC2)", () => {
	it("allows the workspace directory and the folders of its workspace.json", () => {
		const folder = tempDir("letra-gate-folder-");
		const other = tempDir("letra-gate-other-");
		const workspace = useWorkspaceFixture(folder);

		const gate = writeGateForWorkspace(workspace.dir);

		expect(gate.roots).toEqual([realpathSync.native(workspace.dir), folder]);
		gate.writeFile(join(folder, "AGENTS.md"), "agents");
		gate.writeFile(join(workspace.dir, "specs", "a", "spec.md"), "spec");
		expect(() => gate.writeFile(join(other, "AGENTS.md"), "nope")).toThrow(
			WriteOutsideWorkspaceError,
		);
		expect(existsSync(join(other, "AGENTS.md"))).toBe(false);
	});

	it("resolves the workspace of a registered folder", () => {
		const folder = tempDir("letra-gate-folder-");
		const workspace = useWorkspaceFixture(folder);

		expect(writeGateFor(folder).roots).toEqual([realpathSync.native(workspace.dir), folder]);
		expect(writeGateFor(workspace.dir).roots).toEqual([
			realpathSync.native(workspace.dir),
			folder,
		]);
	});

	it("keeps only the workspace directory when workspace.json is unreadable", () => {
		const folder = tempDir("letra-gate-folder-");
		const workspace = useWorkspaceFixture(folder);
		writeFileSync(join(workspace.dir, "workspace.json"), "{ broken");

		expect(writeGateForWorkspace(workspace.dir).roots).toEqual([
			realpathSync.native(workspace.dir),
		]);
	});

	it("the gate of a new workspace allows only that directory, before it exists", () => {
		const parent = tempDir("letra-gate-parent-");
		const dir = join(parent, "novo");

		const gate = writeGateForNewWorkspace(dir);
		gate.writeFile(join(dir, "workspace.json"), "{}");

		expect(readFileSync(join(dir, "workspace.json"), "utf8")).toBe("{}");
		expect(() => gate.mkdir(join(parent, "irmao"))).toThrow(WriteOutsideWorkspaceError);
	});
});
