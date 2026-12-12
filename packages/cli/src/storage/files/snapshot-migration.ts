import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Item, Workflow } from "../../commands/flow-init.js";
import { commitWorkspaceTransaction } from "./workspace-transaction.js";
import { getLetraDir } from "../../workspace/resolver.js";
import {
	securityReportFingerprint,
	type SecurityBaseline,
	type SecurityReviewReport,
} from "../../security/scoped-review.js";
import {
	buildBaselineSnapshot,
	buildReviewSnapshot,
	serializeSnapshot,
	snapshotSha256,
	type SecurityBaselineRef,
	type SecurityReviewRef,
} from "../../security/snapshot-store.js";

/**
 * ITEM-88 migration: items written before the snapshots had their own files
 * carry `securityBaseline` and `securityReview` inside workflow.json. They move
 * to `reports/security/`, the item keeps a reference.
 */

interface LegacyItem extends Item {
	securityBaseline?: SecurityBaseline;
	securityReview?: SecurityReviewReport;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function legacyItems(workflow: Workflow): LegacyItem[] {
	return (workflow.items ?? []).filter(
		(item): item is LegacyItem =>
			isObject(item) &&
			(isObject((item as LegacyItem).securityBaseline) ||
				isObject((item as LegacyItem).securityReview)),
	);
}

export function hasEmbeddedSnapshots(workflow: Workflow): boolean {
	return legacyItems(workflow).length > 0;
}

interface PlannedItem {
	item: LegacyItem;
	baselineRef?: SecurityBaselineRef;
	reviewRef?: SecurityReviewRef;
}

/**
 * The embedded report carried a full copy of its baseline; the file keeps
 * `{ fingerprint, capturedAt, sha256 }`. That context is part of what the
 * report's seal covers, so a seal that was valid is recomputed over the reduced
 * context. A seal that was already invalid stays as it was: the gate refuses it.
 */
function reduceReport(
	report: SecurityReviewReport,
	baselineRef: SecurityBaselineRef | undefined,
): SecurityReviewReport {
	const embedded = (report.context as { baseline?: unknown } | undefined)?.baseline;
	if (!isObject(embedded) || !("files" in embedded)) return report;
	const full = embedded as unknown as SecurityBaseline;
	const sha256 =
		baselineRef && baselineRef.fingerprint === full.fingerprint
			? baselineRef.sha256
			: snapshotSha256(serializeSnapshot(full));
	const sealWasValid = report.reportFingerprint === securityReportFingerprint(report);
	const reduced: SecurityReviewReport = {
		...report,
		context: {
			...report.context,
			baseline: { fingerprint: full.fingerprint ?? "", capturedAt: full.capturedAt, sha256 },
		},
	};
	if (sealWasValid) reduced.reportFingerprint = securityReportFingerprint(reduced);
	return reduced;
}

/**
 * Writes the snapshot files for every embedded snapshot, proves each one reads
 * back with the hash it was given, and only then replaces the embedded data in
 * `workflow` with references. workflow.json itself is not written here: the
 * caller saves it afterwards, so an interruption leaves the embedded data (and
 * harmless, identical files) behind and the next load finishes the job.
 */
export function externalizeSnapshots(root: string, workflow: Workflow): number {
	const items = legacyItems(workflow);
	if (items.length === 0) return 0;
	const dataDir = getLetraDir(root);
	const files = new Map<string, string>();
	const planned: PlannedItem[] = [];
	for (const item of items) {
		const plan: PlannedItem = { item };
		if (isObject(item.securityBaseline)) {
			const snapshot = buildBaselineSnapshot(item.id, item.securityBaseline);
			files.set(snapshot.ref.path, snapshot.contents);
			plan.baselineRef = snapshot.ref;
		}
		if (isObject(item.securityReview)) {
			const reduced = reduceReport(item.securityReview, plan.baselineRef);
			const snapshot = buildReviewSnapshot(item.id, reduced);
			// A report file that is not this item's embedded report is kept beside the new one.
			const existing = join(dataDir, snapshot.ref.path);
			if (existsSync(existing)) {
				const onDisk = readFileSync(existing, "utf8");
				if (
					onDisk !== serializeSnapshot(item.securityReview) &&
					onDisk !== snapshot.contents
				) {
					files.set(
						snapshot.ref.path.replace(
							/\.json$/,
							`.pre-migration-${snapshotSha256(onDisk).slice(0, 8)}.json`,
						),
						onDisk,
					);
				}
			}
			files.set(snapshot.ref.path, snapshot.contents);
			plan.reviewRef = snapshot.ref;
		}
		planned.push(plan);
	}

	const writes = [...files].map(([path, contents]) => {
		const absolute = join(dataDir, path);
		const current = existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
		return {
			path: absolute,
			expectedHash: current === null ? null : snapshotSha256(current),
			contents,
		};
	});
	commitWorkspaceTransaction(root, { transactionId: randomUUID(), writes, validate: () => {} });

	for (const [path, contents] of files) {
		const absolute = join(dataDir, path);
		if (
			!existsSync(absolute) ||
			snapshotSha256(readFileSync(absolute, "utf8")) !== snapshotSha256(contents)
		) {
			throw new Error(`SECURITY_SNAPSHOT_MIGRATION_VERIFY_FAILED:${path}`);
		}
	}

	for (const { item, baselineRef, reviewRef } of planned) {
		if (baselineRef) item.securityBaselineRef = baselineRef;
		if (reviewRef) item.securityReviewRef = reviewRef;
		// biome-ignore lint/performance/noDelete: the key must leave the persisted item, not stay as undefined.
		delete item.securityBaseline;
		// biome-ignore lint/performance/noDelete: same.
		delete item.securityReview;
	}
	return planned.length;
}
