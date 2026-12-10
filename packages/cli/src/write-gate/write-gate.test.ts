import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWriteGate, type GateFileSystem, WriteOutsideWorkspaceError } from "./index.js";
import * as nodeFs from "node:fs";

const scratch: string[] = [];

function tempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	scratch.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function refusal(action: () => unknown): WriteOutsideWorkspaceError {
	try {
		action();
	} catch (error) {
		expect(error).toBeInstanceOf(WriteOutsideWorkspaceError);
		return error as WriteOutsideWorkspaceError;
	}
	throw new Error("expected the gate to refuse the write");
}

describe("write gate: the real destination must be inside the roots (ITEM-139 AC2)", () => {
	it("writes a file inside the workspace and inside a registered folder", () => {
		const workspace = tempDir("letra-gate-ws-");
		const folder = tempDir("letra-gate-folder-");
		const gate = createWriteGate({ roots: [workspace, folder] });

		gate.writeFile(join(workspace, "specs", "x", "spec.md"), "spec");
		gate.writeFile(join(folder, "AGENTS.md"), "agents");

		expect(readFileSync(join(workspace, "specs", "x", "spec.md"), "utf8")).toBe("spec");
		expect(readFileSync(join(folder, "AGENTS.md"), "utf8")).toBe("agents");
	});

	it("refuses a path that leaves the roots through `..`", () => {
		const workspace = tempDir("letra-gate-ws-");
		const outside = tempDir("letra-gate-out-");
		const gate = createWriteGate({ roots: [workspace] });
		const requested = join(
			workspace,
			"specs",
			"..",
			"..",
			relative(join(workspace, ".."), outside),
			"x.md",
		);

		refusal(() => gate.writeFile(requested, "nope"));
		expect(existsSync(join(outside, "x.md"))).toBe(false);
	});

	it("resolves a relative path against the current directory, not against a root", () => {
		const workspace = tempDir("letra-gate-ws-");
		const gate = createWriteGate({ roots: [workspace] });

		const error = refusal(() => gate.writeFile("relative-file.md", "nope"));
		expect(error.realPath).toBe(join(realpathSync.native(process.cwd()), "relative-file.md"));
		expect(existsSync(join(process.cwd(), "relative-file.md"))).toBe(false);
	});

	it("refuses a write through a link inside the folder that points outside", () => {
		const folder = tempDir("letra-gate-folder-");
		const outside = tempDir("letra-gate-out-");
		symlinkSync(outside, join(folder, "linked"), "junction");
		const gate = createWriteGate({ roots: [folder] });

		const error = refusal(() => gate.writeFile(join(folder, "linked", "escape.md"), "nope"));
		expect(error.realPath).toBe(join(outside, "escape.md"));
		expect(existsSync(join(outside, "escape.md"))).toBe(false);
	});

	it("refuses a write through a link whose target does not exist yet", () => {
		const folder = tempDir("letra-gate-folder-");
		const outside = tempDir("letra-gate-out-");
		const missing = join(outside, "not-yet");
		symlinkSync(missing, join(folder, "dangling"), "junction");
		const gate = createWriteGate({ roots: [folder] });

		refusal(() => gate.writeFile(join(folder, "dangling", "escape.md"), "nope"));
		refusal(() => gate.mkdir(join(folder, "dangling")));
		expect(existsSync(missing)).toBe(false);
	});

	it("accepts a link inside the folder that points to another place inside the roots", () => {
		const folder = tempDir("letra-gate-folder-");
		mkdirSync(join(folder, "real"));
		symlinkSync(join(folder, "real"), join(folder, "alias"), "junction");
		const gate = createWriteGate({ roots: [folder] });

		gate.writeFile(join(folder, "alias", "ok.md"), "ok");
		expect(readFileSync(join(folder, "real", "ok.md"), "utf8")).toBe("ok");
	});

	it("refuses a root that is a sibling with the same prefix", () => {
		const parent = tempDir("letra-gate-parent-");
		mkdirSync(join(parent, "ws"));
		mkdirSync(join(parent, "ws-other"));
		const gate = createWriteGate({ roots: [join(parent, "ws")] });

		refusal(() => gate.writeFile(join(parent, "ws-other", "x.md"), "nope"));
	});

	it("refuses every kind of write, not only writeFile", () => {
		const workspace = tempDir("letra-gate-ws-");
		const outside = tempDir("letra-gate-out-");
		writeFileSync(join(outside, "keep.md"), "keep");
		writeFileSync(join(workspace, "inside.md"), "inside");
		const gate = createWriteGate({ roots: [workspace] });
		const target = join(outside, "keep.md");

		refusal(() => gate.replaceFile(target, "x"));
		refusal(() => gate.appendFile(target, "x"));
		refusal(() => gate.remove(target));
		refusal(() => gate.removeEmptyDir(outside));
		refusal(() => gate.mkdir(join(outside, "dir")));
		refusal(() => gate.rename(join(workspace, "inside.md"), target));
		refusal(() => gate.rename(target, join(workspace, "moved.md")));
		refusal(() => gate.copyFile(join(workspace, "inside.md"), target));
		expect(readFileSync(target, "utf8")).toBe("keep");
		expect(readdirSync(outside)).toEqual(["keep.md"]);
	});
});

describe("write gate: removing", () => {
	it("removes a link inside the folder without touching what it points to outside", () => {
		const folder = tempDir("letra-gate-folder-");
		const outside = tempDir("letra-gate-out-");
		writeFileSync(join(outside, "keep.md"), "keep");
		symlinkSync(outside, join(folder, "linked"), "junction");
		const gate = createWriteGate({ roots: [folder] });

		gate.remove(join(folder, "linked"), { recursive: true });

		expect(existsSync(join(folder, "linked"))).toBe(false);
		expect(readFileSync(join(outside, "keep.md"), "utf8")).toBe("keep");
		refusal(() => gate.remove(join(outside, "missing.md")));
	});

	it("removes a root itself, as a failed init does with the workspace it created", () => {
		const parent = tempDir("letra-gate-parent-");
		const workspace = join(parent, "ws");
		mkdirSync(join(workspace, "specs"), { recursive: true });
		const gate = createWriteGate({ roots: [workspace] });

		gate.remove(workspace, { recursive: true });

		expect(readdirSync(parent)).toEqual([]);
	});
});

describe("write gate: nothing in ~/.letra outside workspaces/<x> (ITEM-139)", () => {
	it("refuses ~/.letra even when a registered folder holds it, and accepts the workspace", () => {
		const home = realpathSync.native(homedir());
		const workspace = join(home, ".letra", "workspaces", "ws-a");
		mkdirSync(workspace, { recursive: true });
		const gate = createWriteGate({ roots: [home, workspace] });

		refusal(() => gate.writeFile(join(home, ".letra", "config.json"), "{}"));
		refusal(() => gate.mkdir(join(home, ".letra", "workspaces", "ws-b")));
		gate.writeFile(join(workspace, "context.md"), "ok");
		expect(existsSync(join(home, ".letra", "config.json"))).toBe(false);
		expect(readFileSync(join(workspace, "context.md"), "utf8")).toBe("ok");
	});
});

type Step = "write" | "verify" | "rename";

/** node:fs with one step of the replacement broken. */
function failingAt(step: Step): GateFileSystem {
	return {
		writeFileSync: ((...args: Parameters<typeof nodeFs.writeFileSync>) => {
			if (step === "write") {
				nodeFs.writeFileSync(args[0], "partial");
				throw new Error("disk full");
			}
			return nodeFs.writeFileSync(...args);
		}) as typeof nodeFs.writeFileSync,
		appendFileSync: nodeFs.appendFileSync,
		readFileSync: ((...args: Parameters<typeof nodeFs.readFileSync>) =>
			step === "verify"
				? Buffer.from("corrupted")
				: nodeFs.readFileSync(...args)) as typeof nodeFs.readFileSync,
		renameSync: ((...args: Parameters<typeof nodeFs.renameSync>) => {
			if (step === "rename") throw new Error("rename failed");
			return nodeFs.renameSync(...args);
		}) as typeof nodeFs.renameSync,
		rmSync: nodeFs.rmSync,
		rmdirSync: nodeFs.rmdirSync,
		mkdirSync: nodeFs.mkdirSync,
		copyFileSync: nodeFs.copyFileSync,
	};
}

describe("write gate: verifiable replacement (ITEM-139 AC3)", () => {
	it("replaces the old file with the new content and leaves nothing beside it", () => {
		const workspace = tempDir("letra-gate-ws-");
		const target = join(workspace, "AGENTS.md");
		writeFileSync(target, "old");

		createWriteGate({ roots: [workspace] }).replaceFile(target, "new");

		expect(readFileSync(target, "utf8")).toBe("new");
		expect(readdirSync(workspace)).toEqual(["AGENTS.md"]);
	});

	for (const step of ["write", "verify", "rename"] as const) {
		it(`a failure at the ${step} step keeps the old file intact and leaves no temporary`, () => {
			const workspace = tempDir("letra-gate-ws-");
			const target = join(workspace, "AGENTS.md");
			writeFileSync(target, "old");
			const gate = createWriteGate({ roots: [workspace], fileSystem: failingAt(step) });

			expect(() => gate.replaceFile(target, "new")).toThrow();

			expect(readFileSync(target, "utf8")).toBe("old");
			expect(readdirSync(workspace)).toEqual(["AGENTS.md"]);
		});
	}

	it("a failure when the file did not exist leaves no file and no temporary", () => {
		const workspace = tempDir("letra-gate-ws-");
		const gate = createWriteGate({ roots: [workspace], fileSystem: failingAt("verify") });

		expect(() => gate.replaceFile(join(workspace, "new.md"), "new")).toThrow();
		expect(readdirSync(workspace)).toEqual([]);
	});
});

describe("write gate: the refusal teaches (ITEM-139 AC5)", () => {
	it("carries the code, the requested path, the real path and the allowed roots", () => {
		const workspace = tempDir("letra-gate-ws-");
		const folder = tempDir("letra-gate-folder-");
		const outside = tempDir("letra-gate-out-");
		symlinkSync(outside, join(folder, "linked"), "junction");
		const gate = createWriteGate({ roots: [workspace, folder] });
		const requested = join(folder, "linked", "x.md");

		const error = refusal(() => gate.writeFile(requested, "nope"));

		expect(error.code).toBe("WRITE_OUTSIDE_WORKSPACE");
		expect(error.requestedPath).toBe(requested);
		expect(error.realPath).toBe(join(outside, "x.md"));
		expect(error.allowedRoots).toEqual([workspace, folder]);
		expect(error.message).toContain("WRITE_OUTSIDE_WORKSPACE");
		expect(error.message).toContain(requested);
		expect(error.message).toContain(join(outside, "x.md"));
		expect(error.message).toContain(folder);
	});
});
