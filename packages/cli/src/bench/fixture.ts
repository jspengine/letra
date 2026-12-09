import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signLocalOperation } from "../identity/signing.js";
import { snapshotSha256 } from "../security/snapshot-store.js";
import {
	createWorkflowDefinition,
	getWorkflowDraft,
	publishWorkflowDraft,
	workflowPublicationDetails,
} from "../workflow-versions/service.js";
import { getLetraDir } from "../workspace/resolver.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

/**
 * Deterministic workspace used by the context-cost benchmark (ITEM-49).
 *
 * It is a small but operable Letra workspace: a published-style harness, one
 * claimable item in `code`, one item for a refusal, and a few finished items
 * that carry a synthetic security snapshot with about the size of a real one
 * (~100 KB baseline + ~113 KB report). Nothing here depends on the clock, the
 * network or the developer's data.
 */

const FIXED_DATE = "2026-07-04T00:00:00.000Z";
const SNAPSHOT_FILES = 750;
const SNAPSHOT_DEPENDENCIES = 220;
const FINISHED_ITEMS = 4;

export const FIXTURE_ITEM_ID = "ITEM-1";
export const FIXTURE_REFUSAL_ITEM_ID = "ITEM-2";

function sha(seed: string): string {
	return createHash("sha256").update(seed).digest("hex");
}

export function syntheticBaseline(itemSeed: string): Record<string, unknown> {
	const files: Record<string, string> = {};
	for (let index = 0; index < SNAPSHOT_FILES; index++) {
		files[`packages/cli/src/module-${String(index).padStart(4, "0")}/file.ts`] = sha(
			`${itemSeed}:file:${index}`,
		);
	}
	const dependencies = Array.from({ length: SNAPSHOT_DEPENDENCIES }, (_, index) => ({
		name: `dependency-${String(index).padStart(3, "0")}`,
		version: `${1 + (index % 7)}.${index % 13}.${index % 5}`,
		integrity: sha(`${itemSeed}:dep:${index}`),
	}));
	return {
		version: "1",
		capturedAt: FIXED_DATE,
		gitRevision: sha(`${itemSeed}:git`).slice(0, 40),
		packageLockSha256: sha(`${itemSeed}:lock`),
		files,
		dependencies,
		fileSnapshotComplete: true,
		dependencySnapshotComplete: true,
		lockfileHashes: { "package-lock.json": sha(`${itemSeed}:lockfile`) },
		dependencyManager: "npm",
		fingerprint: sha(`${itemSeed}:fingerprint`),
	};
}

function syntheticReview(itemSeed: string, baselineSha256: string): Record<string, unknown> {
	return {
		schemaVersion: "1",
		reportFingerprint: sha(`${itemSeed}:report`),
		decision: "clear",
		reasonCode: "SECURITY_SCOPED_CLEAR",
		generatedAt: FIXED_DATE,
		// ITEM-88: the report carries the identity of its baseline, not a copy.
		context: { baseline: { fingerprint: sha(`${itemSeed}:fingerprint`), capturedAt: FIXED_DATE, sha256: baselineSha256 } },
		findings: [],
	};
}

function stageYaml(): string {
	return [
		"id: controlled-flow",
		"version: 1.0.0",
		"name: Controlled Flow",
		"description: benchmark fixture",
		"defaultPolicy: default",
		"stages:",
		"  - id: code",
		"    name: Code",
		"    order: 0",
		"    zone: doing",
		'    agents: ["implementer"]',
		"    transitions:",
		"      - target: review",
		"  - id: review",
		"    name: Review",
		"    order: 1",
		"    zone: doing",
		'    agents: ["reviewer"]',
		"  - id: done",
		"    name: Done",
		"    order: 2",
		"    zone: done",
	].join("\n");
}

function writeSpec(root: string, name: string, acs: string[]): void {
	const dir = join(root, "specs", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "spec.md"),
		[
			`# Spec: ${name}`,
			"",
			"## Outcome",
			"Benchmark fixture spec with enough detail for validation.",
			"",
			"## Acceptance Criteria",
			...acs.map((ac, index) => `- [ ] **AC${index + 1}**: ${ac}`),
			"",
		].join("\n"),
	);
}

/** Builds the fixture workspace in a fresh temp directory and returns its root. */
export function createBenchFixture(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-bench-"));
	// The workspace lives in ~/.letra/workspaces (the home of the process, isolated by
	// the caller) and `root` is its registered folder; `letra` is the data directory.
	const letra = useWorkspaceFixture(root).dir;
	mkdirSync(join(letra, "identity"), { recursive: true });
	writeFileSync(
		join(letra, "identity", "local.json"),
		JSON.stringify({
			id: "human:owner",
			osUser: "owner",
			hostname: "bench-host",
			createdAt: FIXED_DATE,
		}),
	);

	writeSpec(letra, "bench-primary", [
		"the primary item reports its context",
		"the report is written to disk",
	]);
	writeSpec(letra, "bench-refusal", ["the refusal item has a pending criterion"]);

	// ITEM-88: the snapshots live in `reports/security/`; the item keeps references.
	mkdirSync(join(letra, "reports", "security"), { recursive: true });
	const finished = Array.from({ length: FINISHED_ITEMS }, (_, index) => {
		const id = `ITEM-${index + 3}`;
		const baseline = syntheticBaseline(id);
		const baselineText = JSON.stringify(baseline, null, 2);
		const baselineSha256 = snapshotSha256(baselineText);
		const review = syntheticReview(id, baselineSha256);
		const reviewText = JSON.stringify(review, null, 2);
		writeFileSync(join(letra, "reports", "security", `${id}.baseline.json`), baselineText);
		writeFileSync(join(letra, "reports", "security", `${id}.json`), reviewText);
		return {
			id,
			description: `Finished item ${index + 1} with a recorded security snapshot`,
			stage: "done",
			createdAt: FIXED_DATE,
			securityBaselineRef: {
				path: `reports/security/${id}.baseline.json`,
				sha256: baselineSha256,
				fingerprint: baseline.fingerprint,
				capturedAt: FIXED_DATE,
				complete: true,
			},
			securityReviewRef: {
				path: `reports/security/${id}.json`,
				sha256: snapshotSha256(reviewText),
				reportFingerprint: review.reportFingerprint,
				decision: "clear",
				reasonCode: "SECURITY_SCOPED_CLEAR",
				generatedAt: FIXED_DATE,
			},
		};
	});

	writeFileSync(
		join(letra, "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Context cost benchmark",
				createdAt: FIXED_DATE,
				updatedAt: FIXED_DATE,
				template: "controlled-flow",
				harnessVersion: "v0.2.0",
				stages: [
					{ id: "code", name: "Code", order: 0, zone: "doing", allow: ["review"] },
					{ id: "review", name: "Review", order: 1, zone: "doing" },
					{ id: "done", name: "Done", order: 2, zone: "done" },
				],
				items: [
					{
						id: FIXTURE_ITEM_ID,
						description: "Primary benchmark item",
						stage: "code",
						spec: "bench-primary",
						createdAt: FIXED_DATE,
					},
					{
						id: FIXTURE_REFUSAL_ITEM_ID,
						description: "Item that is never claimed",
						stage: "code",
						spec: "bench-refusal",
						createdAt: FIXED_DATE,
					},
					...finished,
				],
				tools: [],
			},
			null,
			2,
		),
	);

	const harness = join(letra, "harness", "v0.2.0");
	for (const dir of ["flows", "gates", "roles"])
		mkdirSync(join(harness, dir), { recursive: true });
	writeFileSync(join(harness, "flows", "controlled-flow.yaml"), stageYaml());
	writeFileSync(
		join(harness, "roles", "implementer.yaml"),
		"id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n",
	);
	writeFileSync(
		join(harness, "roles", "reviewer.yaml"),
		"id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\n  - done\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n",
	);
	publishFixtureWorkflow(root);
	return root;
}

/**
 * A Run only exists for an item pinned to a published workflow version, which
 * is how a real workspace operates. Publishing is signed by the local human,
 * the way the CLI does it after the person confirms.
 */
function publishFixtureWorkflow(root: string): void {
	const created = createWorkflowDefinition(root, {
		name: "Context cost benchmark",
		actor: "human:owner",
		content: {
			name: "Context cost benchmark",
			initialStageId: "code",
			stages: [
				{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] },
				{ id: "review", allow: ["reviewer"], transitions: [{ target: "done" }] },
				{ id: "done", allow: ["reviewer"], final: true },
			],
		},
	});
	const reason = "Publish the benchmark workflow.";
	const proof = signLocalOperation(
		root,
		"human:owner",
		"workflow.publish",
		workflowPublicationDetails(getWorkflowDraft(root, created.definition.id).content, reason),
	);
	const published = publishWorkflowDraft(root, created.definition.id, {
		expectedRevision: 1,
		actor: "human:owner",
		reason,
		proof,
	});

	const workflowPath = join(getLetraDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8")) as {
		items: Array<Record<string, unknown>>;
	};
	for (const item of workflow.items) {
		item.workflowVersionId = published.id;
		item.workflowVersionNumber = published.number;
	}
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
}
