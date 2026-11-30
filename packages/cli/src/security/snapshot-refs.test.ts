import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkflow, saveWorkflow, type Item, type Workflow } from "../commands/flow-init.js";
import { setWorkspaceTransactionFailureInjectorForTests } from "../domain-operations/workspace-transaction.js";
import { GateChecker } from "../harness/gate-checker.js";
import { syntheticBaseline } from "../bench/fixture.js";
import { securityReportFingerprint } from "./scoped-review.js";
import {
	cleanupLegacyWorkspaces,
	legacyWorkspace,
	securityManifest as manifest,
} from "./legacy-snapshot-fixture.js";
import {
	baselineSnapshotPath,
	reviewSnapshotPath,
	snapshotSha256,
	stageItemReview,
} from "./snapshot-store.js";

afterEach(() => {
	setWorkspaceTransactionFailureInjectorForTests(undefined);
	cleanupLegacyWorkspaces();
});

function verdict(root: string, item: Item) {
	return new GateChecker(root, manifest).check("security-clear", item);
}

function backupFiles(dataDir: string): string[] {
	const dir = join(dataDir, "backups");
	return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe("AC3: migration of the existing snapshots", () => {
	it("moves each snapshot to its own file, hash-checked against the old embedded content", () => {
		const ws = legacyWorkspace();
		const workflow = loadWorkflow(ws.root);
		const item = workflow?.items.find((candidate) => candidate.id === "ITEM-93") as Item &
			Record<string, unknown>;
		expect(item.securityBaseline).toBeUndefined();
		expect(item.securityReview).toBeUndefined();

		const baselineFile = join(ws.dataDir, baselineSnapshotPath("ITEM-93"));
		const baselineText = readFileSync(baselineFile, "utf8");
		expect(JSON.parse(baselineText)).toEqual(JSON.parse(JSON.stringify(ws.baseline)));
		expect(item.securityBaselineRef).toEqual({
			path: "reports/security/ITEM-93.baseline.json",
			sha256: snapshotSha256(baselineText),
			fingerprint: ws.baseline.fingerprint,
			capturedAt: ws.baseline.capturedAt,
			complete: true,
		});

		const reportText = readFileSync(join(ws.dataDir, reviewSnapshotPath("ITEM-93")), "utf8");
		const report = JSON.parse(reportText);
		expect(item.securityReviewRef).toEqual({
			path: "reports/security/ITEM-93.json",
			sha256: snapshotSha256(reportText),
			reportFingerprint: report.reportFingerprint,
			decision: ws.legacyReport.decision,
			reasonCode: ws.legacyReport.reasonCode,
			generatedAt: ws.legacyReport.generatedAt,
		});
		// The report keeps everything but the baseline copy, which becomes a reference.
		expect(report.context.baseline).toEqual({
			fingerprint: ws.baseline.fingerprint,
			capturedAt: ws.baseline.capturedAt,
			sha256: item.securityBaselineRef?.sha256,
		});
		const { context: oldContext, reportFingerprint: _oldSeal, ...oldRest } = ws.legacyReport;
		const { context: newContext, reportFingerprint: _newSeal, ...newRest } = report;
		expect(newRest).toEqual(JSON.parse(JSON.stringify(oldRest)));
		expect({ ...newContext, baseline: null }).toEqual({
			...JSON.parse(JSON.stringify(oldContext)),
			baseline: null,
		});
		// Still sealed: the seal is recomputed over the reduced context.
		expect(report.reportFingerprint).toBe(securityReportFingerprint(report));
		expect(item.securityReviewRef?.reportFingerprint).toBe(report.reportFingerprint);
	});

	it("backs up the workflow before the migration and shrinks it", () => {
		const ws = legacyWorkspace();
		loadWorkflow(ws.root);
		const backups = backupFiles(ws.dataDir);
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(ws.dataDir, "backups", backups[0] as string), "utf8")).toBe(
			ws.original,
		);
		expect(statSync(ws.workflowPath).size).toBeLessThan(ws.original.length);
	});

	it("is idempotent: a second load changes nothing", () => {
		const ws = legacyWorkspace();
		loadWorkflow(ws.root);
		const snapshot = (): string =>
			JSON.stringify([
				readFileSync(ws.workflowPath, "utf8"),
				readFileSync(join(ws.dataDir, baselineSnapshotPath("ITEM-93")), "utf8"),
				readFileSync(join(ws.dataDir, reviewSnapshotPath("ITEM-93")), "utf8"),
				backupFiles(ws.dataDir),
			]);
		const first = snapshot();
		loadWorkflow(ws.root);
		loadWorkflow(ws.root);
		expect(snapshot()).toBe(first);
	});

	it("gives the security gate the same verdict as before the migration", () => {
		const ws = legacyWorkspace();
		// Before ITEM-88 this report (sealed, in scope, not expired) cleared the gate.
		const workflow = loadWorkflow(ws.root);
		const item = workflow?.items.find((candidate) => candidate.id === "ITEM-93") as Item;
		expect(verdict(ws.root, item)).toMatchObject({
			allowed: true,
			reasonCode: "SECURITY_SCOPED_CLEAR",
		});
	});

	it("keeps the embedded data when the migration is interrupted, and finishes on the next load", () => {
		const ws = legacyWorkspace();
		let commits = 0;
		// The first commit writes the snapshot files; fail the second, the one that swaps in the references.
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point !== "after-prepare") return;
			commits += 1;
			if (commits === 2) throw new Error("INJECTED_MIGRATION_FAILURE");
		});
		loadWorkflow(ws.root);
		expect(readFileSync(ws.workflowPath, "utf8")).toBe(ws.original);
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		const workflow = loadWorkflow(ws.root);
		const item = workflow?.items.find((candidate) => candidate.id === "ITEM-93") as Item;
		expect(item.securityBaselineRef?.path).toBe("reports/security/ITEM-93.baseline.json");
		expect(verdict(ws.root, item)).toMatchObject({ allowed: true });
	});

	it("shrinks a workspace with ~100 KB snapshots per item below 300 KB", () => {
		const ws = legacyWorkspace();
		const workflow = JSON.parse(ws.original);
		workflow.items = Array.from({ length: 26 }, (_, index) => ({
			id: `ITEM-${index + 10}`,
			description: "Finished item",
			stage: "security",
			createdAt: "2026-11-30T00:00:00.000Z",
			securityBaseline: syntheticBaseline(`ITEM-${index + 10}`),
			securityReview: {
				schemaVersion: "1",
				reportFingerprint: "x",
				decision: "clear",
				reasonCode: "SECURITY_SCOPED_CLEAR",
				generatedAt: "2026-11-30T00:00:00.000Z",
				context: { baseline: syntheticBaseline(`ITEM-${index + 10}`) },
				findings: [],
			},
		}));
		writeFileSync(ws.workflowPath, JSON.stringify(workflow, null, 2), "utf8");
		expect(statSync(ws.workflowPath).size).toBeGreaterThan(5_000_000);
		const migrated = loadWorkflow(ws.root);
		expect(statSync(ws.workflowPath).size).toBeLessThan(300_000);
		const largestItem = Math.max(
			...(migrated?.items ?? []).map((item) => JSON.stringify(item).length),
		);
		expect(largestItem).toBeLessThan(15_000);
		for (const item of migrated?.items ?? []) {
			expect(item).not.toHaveProperty("securityBaseline");
			expect(item).not.toHaveProperty("securityReview");
			const ref = item.securityBaselineRef;
			expect(
				snapshotSha256(readFileSync(join(ws.dataDir, ref?.path as string), "utf8")),
			).toBe(ref?.sha256);
		}
	});
});

describe("AC4: the gate fails closed when a referenced file is gone or altered", () => {
	function migrated() {
		const ws = legacyWorkspace();
		const workflow = loadWorkflow(ws.root) as Workflow;
		const item = workflow.items.find((candidate) => candidate.id === "ITEM-93") as Item;
		expect(verdict(ws.root, item).allowed).toBe(true);
		return {
			...ws,
			item,
			baselineFile: join(ws.dataDir, baselineSnapshotPath("ITEM-93")),
			reportFile: join(ws.dataDir, reviewSnapshotPath("ITEM-93")),
		};
	}

	it("refuses with SECURITY_BASELINE_INVALID when the baseline file is deleted", () => {
		const ws = migrated();
		rmSync(ws.baselineFile);
		expect(verdict(ws.root, ws.item)).toMatchObject({
			allowed: false,
			reasonCode: "SECURITY_BASELINE_INVALID",
		});
	});

	it("refuses with SECURITY_BASELINE_INVALID when the baseline file is altered", () => {
		const ws = migrated();
		const altered = JSON.parse(readFileSync(ws.baselineFile, "utf8"));
		altered.files["src/other.ts"] = "0".repeat(64);
		writeFileSync(ws.baselineFile, JSON.stringify(altered, null, 2), "utf8");
		expect(verdict(ws.root, ws.item)).toMatchObject({
			allowed: false,
			reasonCode: "SECURITY_BASELINE_INVALID",
		});
	});

	it("refuses with SECURITY_REVIEW_REQUIRED when the report file is deleted", () => {
		const ws = migrated();
		rmSync(ws.reportFile);
		expect(verdict(ws.root, ws.item)).toMatchObject({
			allowed: false,
			reasonCode: "SECURITY_REVIEW_REQUIRED",
		});
	});

	it("refuses with SECURITY_REVIEW_REQUIRED when the report file is altered", () => {
		const ws = migrated();
		const altered = JSON.parse(readFileSync(ws.reportFile, "utf8"));
		altered.blockingFindings = [];
		altered.decision = "clear";
		altered.scannerEvidence = [];
		writeFileSync(ws.reportFile, JSON.stringify(altered, null, 2), "utf8");
		expect(verdict(ws.root, ws.item)).toMatchObject({ allowed: false });
		expect(["SECURITY_REVIEW_REQUIRED", "SECURITY_SCAN_FAILED"]).toContain(
			verdict(ws.root, ws.item).reasonCode,
		);
	});

	it("refuses with SECURITY_REVIEW_REQUIRED when the altered report also gets a matching reference hash but not a valid seal", () => {
		const ws = migrated();
		const altered = JSON.parse(readFileSync(ws.reportFile, "utf8"));
		altered.blockingFindings = [{ id: "forged", severity: "high" }];
		const contents = JSON.stringify(altered, null, 2);
		writeFileSync(ws.reportFile, contents, "utf8");
		const item = {
			...ws.item,
			securityReviewRef: {
				...(ws.item.securityReviewRef as NonNullable<Item["securityReviewRef"]>),
				sha256: snapshotSha256(contents),
			},
		};
		expect(verdict(ws.root, item)).toMatchObject({
			allowed: false,
			reasonCode: "SECURITY_REVIEW_REQUIRED",
		});
	});

	it("never clears an item that has no reference, even when a report file sits at the usual path", () => {
		const ws = migrated();
		const { securityReviewRef: _ref, ...withoutRef } = ws.item;
		expect(verdict(ws.root, withoutRef as Item)).toMatchObject({
			allowed: false,
			reasonCode: "SECURITY_REVIEW_REQUIRED",
		});
	});
});

describe("AC5: the snapshot file and workflow.json are written together", () => {
	function stagedWorkflow() {
		const ws = legacyWorkspace();
		const workflow = loadWorkflow(ws.root) as Workflow;
		const item = workflow.items.find((candidate) => candidate.id === "ITEM-94") as Item;
		const report = JSON.parse(
			readFileSync(join(ws.dataDir, reviewSnapshotPath("ITEM-93")), "utf8"),
		);
		stageItemReview(workflow, item, {
			...report,
			context: { ...report.context, itemId: "ITEM-94" },
		});
		return {
			...ws,
			workflow,
			item,
			target: join(ws.dataDir, reviewSnapshotPath("ITEM-94")),
			before: readFileSync(ws.workflowPath, "utf8"),
		};
	}

	it("leaves neither an orphan reference nor an orphan file when the failure comes before the commit", () => {
		const ws = stagedWorkflow();
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point === "after-prepare") throw new Error("INJECTED_BEFORE_COMMIT");
		});
		expect(() => saveWorkflow(ws.root, ws.workflow)).toThrow("INJECTED_BEFORE_COMMIT");
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		expect(readFileSync(ws.workflowPath, "utf8")).toBe(ws.before);
		expect(existsSync(ws.target)).toBe(false);
		const reloaded = loadWorkflow(ws.root);
		expect(
			reloaded?.items.find((candidate) => candidate.id === "ITEM-94")?.securityReviewRef,
		).toBeUndefined();
	});

	it("recovers both the file and the reference when the failure comes after the commit marker", () => {
		const ws = stagedWorkflow();
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point === "after-commit-marker") throw new Error("INJECTED_AFTER_MARKER");
		});
		expect(() => saveWorkflow(ws.root, ws.workflow)).toThrow("INJECTED_AFTER_MARKER");
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		const reloaded = loadWorkflow(ws.root);
		const ref = reloaded?.items.find(
			(candidate) => candidate.id === "ITEM-94",
		)?.securityReviewRef;
		expect(ref?.path).toBe("reports/security/ITEM-94.json");
		expect(snapshotSha256(readFileSync(ws.target, "utf8"))).toBe(ref?.sha256);
	});

	it("writes the file and the reference together on success", () => {
		const ws = stagedWorkflow();
		saveWorkflow(ws.root, ws.workflow);
		const reloaded = loadWorkflow(ws.root);
		const ref = reloaded?.items.find(
			(candidate) => candidate.id === "ITEM-94",
		)?.securityReviewRef;
		expect(snapshotSha256(readFileSync(ws.target, "utf8"))).toBe(ref?.sha256);
	});
});
