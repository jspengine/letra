/**
 * ITEM-97 (spec uma-so-resposta-para-onde-estamos): the direction is the one answer to
 * "where are we and what do I do". These pin down what was removed or demoted so a
 * second answer cannot quietly come back.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHANNEL_LINE, NO_STATE_FILES_LINE, mcpServerInstructions, stableBootstrapText } from "../adapters/agent-instructions.js";
import { buildSpecCatalog, readSpecCatalog, writeSpecCatalog } from "../spec-catalog/service.js";
import { hasSubstantiveContent } from "../workspace/substantive.js";
import { createRenamedWorkspace } from "../test/renamed-workspace.js";
import { resolveDirection } from "../agent-direction/service.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "letra-uma-resposta-"));
	useWorkspaceFixture(dir);
	roots.push(dir);
	return dir;
}

function productionFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (["node_modules", "harness"].includes(entry.name)) continue;
			productionFiles(path, out);
		} else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(path);
	}
	return out;
}

describe("AC2 — no fixed recommended command in a generated file", () => {
	it("the adapter code that writes those files names no handoff command", () => {
		const adapters = join(import.meta.dirname, "..", "adapters");
		for (const file of productionFiles(adapters)) {
			const text = readFileSync(file, "utf8");
			expect(text, file).not.toMatch(/flow handoff --to human/);
			expect(text, file).not.toMatch(/command: "letra sitrep"/);
		}
	});
});

describe("AC4 — derived files leave the root of the workspace", () => {
	it("the catalog is written under derived/, never at the root", () => {
		const root = temp();
		const dir = fixtureDir(root);
		mkdirSync(join(fixtureDir(dir), "specs", "a"), { recursive: true });
		writeFileSync(join(fixtureDir(dir), "specs", "a", "spec.md"), "# Spec\n## Acceptance Criteria\n- [ ] **AC1**: x\n");
		writeSpecCatalog(root, null);
		expect(existsSync(join(fixtureDir(dir), "derived", "spec-catalog.json"))).toBe(true);
		expect(existsSync(join(dir, "spec-catalog.json"))).toBe(false);
		expect(existsSync(join(fixtureDir(dir), "derived", "spec-dispositions.json"))).toBe(true);
		expect(existsSync(join(dir, "spec-dispositions.json"))).toBe(false);
	});

	it("a catalog an older version left at the root is still read, then moved on the next write", () => {
		const root = temp();
		const dir = fixtureDir(root);
		mkdirSync(join(fixtureDir(dir), "specs", "a"), { recursive: true });
		writeFileSync(join(fixtureDir(dir), "specs", "a", "spec.md"), "# Spec\n## Acceptance Criteria\n- [ ] **AC1**: x\n");
		writeSpecCatalog(root, null);
		const catalog = readFileSync(join(fixtureDir(dir), "derived", "spec-catalog.json"), "utf8");
		rmSync(join(fixtureDir(dir), "derived"), { recursive: true });
		writeFileSync(join(dir, "spec-catalog.json"), catalog);
		expect(readSpecCatalog(root)).not.toBeNull();
		writeSpecCatalog(root, null);
		expect(existsSync(join(dir, "spec-catalog.json"))).toBe(false);
		expect(existsSync(join(fixtureDir(dir), "derived", "spec-catalog.json"))).toBe(true);
	});

	it("building the catalog on demand writes nothing", () => {
		const root = temp();
		mkdirSync(join(fixtureDir(root), "specs"), { recursive: true });
		buildSpecCatalog(root, null);
		expect(existsSync(join(fixtureDir(root), "spec-catalog.json"))).toBe(false);
		expect(existsSync(join(fixtureDir(root), "derived"))).toBe(false);
	});
});

describe("AC5 — references with no content are not required reading", () => {
	it("empty, title-only and comment-only files are not substantive; real text is", () => {
		const dir = temp();
		const write = (name: string, text: string) => {
			writeFileSync(join(dir, name), text);
			return join(dir, name);
		};
		expect(hasSubstantiveContent(join(dir, "missing.md"))).toBe(false);
		expect(hasSubstantiveContent(write("empty.md", ""))).toBe(false);
		expect(hasSubstantiveContent(write("title.md", "# Constitution\n\n"))).toBe(false);
		expect(hasSubstantiveContent(write("comment.md", "# C\n<!-- fill me in -->\n"))).toBe(false);
		expect(hasSubstantiveContent(write("real.md", "# Constitution\n\nNever skip tests.\n"))).toBe(true);
	});

	it("the direction lists constitution.md as a reference only when it says something", () => {
		const root = createRenamedWorkspace();
		roots.push(root);
		const listed = () => JSON.stringify(resolveDirection(root, {}).references ?? resolveDirection(root, {})).includes("constitution.md");
		writeFileSync(join(fixtureDir(root), "constitution.md"), "# Constitution\n");
		const emptyListed = listed();
		writeFileSync(join(fixtureDir(root), "constitution.md"), "# Constitution\n\nNo secrets in the repository.\n");
		const filledListed = listed();
		expect(emptyListed).toBe(false);
		expect(filledListed).toBe(true);
	});
});

describe("AC7 and AC8 — one channel, and no file as a source of state", () => {
	it("the bootstrap and the MCP instructions say MCP is canonical and the CLI is the fallback", () => {
		expect(stableBootstrapText()).toContain(CHANNEL_LINE);
		expect(CHANNEL_LINE).toMatch(/canonical/);
		expect(CHANNEL_LINE).toMatch(/fallback/);
		expect(mcpServerInstructions()).toMatch(/canonical channel/);
		expect(mcpServerInstructions()).toMatch(/fallback/);
	});

	it("the bootstrap says no file at the root is a source of state", () => {
		expect(NO_STATE_FILES_LINE).toMatch(/no file at the root of the workspace is a source of state/);
		expect(stableBootstrapText()).toContain(NO_STATE_FILES_LINE);
	});
});
