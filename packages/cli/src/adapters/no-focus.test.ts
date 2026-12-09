import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { buildHarnessSnapshot } from "./builder.js";
import { renderLetraHarnessSkill } from "./codex-bootstrap.js";
import { formatAdapterContent } from "./formatters.js";
import { renderAdapterFiles, supportedAdapterTools } from "./generate.js";
import { ADAPTER_ARTIFACTS } from "./registry.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-78 (spec direcao-com-contexto-da-tarefa), AC6: no generated agent file
// names focus.md or `letra focus`; they point to `letra direction --item`.

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	clearWorkspaceCache();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	useWorkspaceFixture(dir);
	roots.push(dir);
	return dir;
}

function expectNoFocus(content: string, where: string) {
	expect(content, where).not.toMatch(/focus\.md/i);
	expect(content, where).not.toContain("letra focus");
	expect(content, where).not.toContain("Foco Atual");
}

describe("AC6 — generated instructions do not mention focus", () => {
	it("every generated artifact of every supported tool, even with a stale focus.md in the data dir", () => {
		const root = tempDir("letra-no-focus-");
		useWorkspaceFixture(root);
		writeFileSync(join(fixtureDir(root), "focus.md"), "# Focus: stale-spec\n**Item**: ITEM-1\n");
		const tools = supportedAdapterTools().map((tool) => tool.id);
		const files = renderAdapterFiles(root, tools, { source: "init", quiet: true });
		expect(files.length).toBeGreaterThanOrEqual(tools.length);
		for (const file of files) expectNoFocus(file.content, file.path);
	});

	it("the instruction artifacts point to the direction of an item", () => {
		const root = tempDir("letra-no-focus-direction-");
		const tools = supportedAdapterTools().map((tool) => tool.id);
		const files = renderAdapterFiles(root, tools, { source: "init", quiet: true });
		const instructions = files.filter((file) => ADAPTER_ARTIFACTS[file.artifactId as keyof typeof ADAPTER_ARTIFACTS]?.kind !== "config");
		expect(instructions.length).toBeGreaterThan(0);
		for (const file of instructions) {
			// ITEM-27: CLAUDE.md imports AGENTS.md, which points to the direction.
			if (file.artifactId === "claude-instructions") expect(file.content, file.path).toContain("@AGENTS.md");
			else expect(file.content, file.path).toContain("letra direction");
		}
	});

	it("the Codex skill", () => {
		expectNoFocus(renderLetraHarnessSkill(), "SKILL.md");
	});

	it("formatAdapterContent, with and without a workflow, in both formats", () => {
		const root = tempDir("letra-no-focus-format-");
		writeFileSync(join(root, "unused.txt"), "x");
		const bare = buildHarnessSnapshot(root, { source: "init" });
		const withWorkflow = buildHarnessSnapshot(root, {
			source: "flow-move",
			workflow: {
				name: "Focus-free",
				stages: [{ id: "code", name: "Code" }],
				items: [{ id: "ITEM-1", description: "Task", stage: "code", spec: "some-spec" }],
			},
			activeStageId: "code",
			primaryItemId: "ITEM-1",
		});
		for (const snapshot of [bare, withWorkflow]) {
			for (const format of ["at", "text"] as const) {
				expectNoFocus(formatAdapterContent(snapshot, format, { source: "flow-move", displayName: "Cursor" }), `${snapshot.hasWorkflow} ${format}`);
			}
		}
	});
});
