/**
 * ITEM-139 AC9 (review R1, P2): the workflow definitions, drafts, revisions, published
 * versions and transaction files are written through the write gate. A folder of
 * `workflow-definitions` linked outside the workspace is refused with
 * WRITE_OUTSIDE_WORKSPACE, and nothing is written outside.
 */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishSigned } from "../test/publish-signed.js";
import { fixtureDir } from "../test/workspace-fixture.js";
import { WRITE_OUTSIDE_WORKSPACE } from "../write-gate/index.js";
import {
	createWorkflowDefinition,
	getWorkflowDraft,
	listWorkflowVersions,
	updateWorkflowDraft,
} from "./service.js";

const temporary: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temporary.push(dir);
	return dir;
}

function workspace(): string {
	const root = tempDir("letra-wv-gate-");
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(root), "identity", "local.json"),
		JSON.stringify({
			id: "human:owner",
			osUser: "publisher",
			hostname: "test-host",
			createdAt: new Date().toISOString(),
		}),
	);
	return root;
}

/** Replaces `path` (inside the workspace) with a junction to a new folder outside it. */
function linkOutside(path: string): string {
	const outside = tempDir("letra-wv-outside-");
	rmSync(path, { recursive: true, force: true });
	symlinkSync(outside, path, "junction");
	return outside;
}

function refusalCode(action: () => unknown): string | undefined {
	try {
		action();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return undefined;
}

const valid = (name = "Flow") => ({
	name,
	initialStageId: "start",
	stages: [
		{ id: "start", transitions: [{ target: "done" }] },
		{ id: "done", final: true },
	],
});

afterEach(() => {
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("workflow versions write through the gate (ITEM-139 AC9)", () => {
	it("refuses to create a definition when workflow-definitions points outside the workspace", () => {
		const root = workspace();
		const outside = linkOutside(join(fixtureDir(root), "workflow-definitions"));

		expect(
			refusalCode(() =>
				createWorkflowDefinition(root, {
					name: "probe",
					actor: "human:owner",
					content: valid(),
				}),
			),
		).toBe(WRITE_OUTSIDE_WORKSPACE);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("refuses to publish into a versions folder linked outside and keeps the draft", () => {
		const root = workspace();
		const { definition } = createWorkflowDefinition(root, {
			name: "Main",
			actor: "human:owner",
			content: valid(),
		});
		const definitionDir = join(fixtureDir(root), "workflow-definitions", definition.id);
		const outside = linkOutside(join(definitionDir, "versions"));

		expect(
			refusalCode(() =>
				publishSigned(root, definition.id, {
					expectedRevision: 1,
					actor: "human:owner",
					reason: "Release",
				}),
			),
		).toBe(WRITE_OUTSIDE_WORKSPACE);
		expect(readdirSync(outside)).toEqual([]);
		expect(listWorkflowVersions(root, definition.id)).toEqual([]);
		expect(existsSync(join(definitionDir, "draft.json"))).toBe(true);
		expect(existsSync(join(definitionDir, "publication.transaction.json"))).toBe(false);
	});

	it("refuses a draft revision into a draft-revisions folder linked outside", () => {
		const root = workspace();
		const { definition } = createWorkflowDefinition(root, {
			name: "Main",
			actor: "human:owner",
			content: valid(),
		});
		const outside = linkOutside(
			join(fixtureDir(root), "workflow-definitions", definition.id, "draft-revisions"),
		);

		expect(
			refusalCode(() =>
				updateWorkflowDraft(root, definition.id, {
					expectedRevision: 1,
					actor: "human:owner",
					content: valid("Changed"),
				}),
			),
		).toBe(WRITE_OUTSIDE_WORKSPACE);
		expect(readdirSync(outside)).toEqual([]);
		expect(getWorkflowDraft(root, definition.id).revision).toBe(1);
	});

	it("still creates, updates and publishes inside the workspace", () => {
		const root = workspace();
		const { definition } = createWorkflowDefinition(root, {
			name: "Main",
			actor: "human:owner",
			content: valid(),
		});
		updateWorkflowDraft(root, definition.id, {
			expectedRevision: 1,
			actor: "human:owner",
			content: valid("Changed"),
		});
		const published = publishSigned(root, definition.id, {
			expectedRevision: 2,
			actor: "human:owner",
			reason: "Release",
		});
		expect(published.number).toBe(1);
		const definitionDir = join(fixtureDir(root), "workflow-definitions", definition.id);
		expect(readdirSync(join(definitionDir, "versions"))).toEqual(["v1.json"]);
		// No temporary left beside the files the gate replaced.
		expect(readdirSync(definitionDir).filter((name) => name.includes(".tmp"))).toEqual([]);
	});
});
