import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessManifest } from "../harness/types.js";
import {
	captureSecurityBaseline,
	createSecurityContext,
	evaluateSecurityReview,
	securityReportFingerprint,
	securityScopeFingerprint,
	securityWorkspaceFingerprint,
} from "./scoped-review.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

/**
 * Test support (ITEM-88): a workspace in the format before the snapshots moved
 * out of workflow.json, with a real baseline and a sealed, clear report.
 */

const roots: string[] = [];

export function cleanupLegacyWorkspaces(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export const securityManifest: HarnessManifest = {
	version: "v0.2.0",
	flows: {},
	roles: {},
	policies: {},
	executors: undefined,
	gates: {
		"security-clear": {
			id: "security-clear",
			name: "Security Clear",
			type: "automated",
			blocking: true,
			blocksHandoff: false,
			description: "Scoped security review",
			check_type: "security-scoped",
		},
	},
};

export const scannerEvidence = [
	{
		name: "test-scanner",
		command: "test scanner",
		version: "1",
		scope: ["src/changed.ts"],
		outcome: "completed" as const,
	},
];

export function legacyWorkspace() {
	const root = mkdtempSync(join(tmpdir(), "letra-snapshot-refs-"));
	useWorkspaceFixture(root);
	roots.push(root);
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src", "changed.ts"), "import 'changed-package';\n", "utf8");
	const beforeHash = createHash("sha256").update("before\n").digest("hex");
	const baseline = captureSecurityBaseline(root, {
		files: { "src/changed.ts": beforeHash },
		dependencies: { "changed-package": "1.0.0" },
		gitRevision: "abc",
		packageLockSha256: "before",
	});
	const context = createSecurityContext({
		itemId: "ITEM-93",
		specId: "security-review-scoped",
		acceptanceCriteria: ["AC5"],
		changedFiles: ["src/changed.ts"],
		changedDependencies: ["changed-package"],
		baseline,
		workspaceFingerprint: securityWorkspaceFingerprint(root),
		scopeFingerprint: securityScopeFingerprint(
			root,
			baseline,
			["src/changed.ts"],
			["changed-package"],
		),
		dependencyPaths: { "changed-package": ["changed-package"] },
	});
	const evaluated = evaluateSecurityReview(
		context,
		[],
		undefined,
		undefined,
		[],
		scannerEvidence,
	);
	// The old format: the report carried a full copy of the baseline in its context, sealed over it.
	const legacyReport = { ...evaluated, context: { ...evaluated.context, baseline } };
	legacyReport.reportFingerprint = securityReportFingerprint(legacyReport as never);
	const dataDir = fixtureDir(root);
	mkdirSync(dataDir, { recursive: true });
	const workflow = {
		version: "1.0",
		name: "Snapshots",
		createdAt: "2026-11-30T00:00:00.000Z",
		updatedAt: "2026-11-30T00:00:00.000Z",
		stages: [{ id: "security", name: "Security", order: 0, zone: "doing" }],
		items: [
			{
				id: "ITEM-93",
				description: "Has snapshots",
				stage: "security",
				spec: "security-review-scoped",
				createdAt: "2026-11-30T00:00:00.000Z",
				securityBaseline: baseline,
				securityReview: legacyReport,
			},
			{
				id: "ITEM-94",
				description: "No snapshots",
				stage: "security",
				createdAt: "2026-11-30T00:00:00.000Z",
			},
		],
		tools: [],
	};
	const workflowPath = join(fixtureDir(dataDir), "workflow.json");
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2), "utf8");
	return {
		root,
		dataDir,
		workflowPath,
		baseline,
		legacyReport,
		original: readFileSync(workflowPath, "utf8"),
	};
}
