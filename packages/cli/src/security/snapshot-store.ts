import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { operationalStore } from "../storage/index.js";
import { getLetraDir } from "../workspace/resolver.js";
import type { SecurityBaseline, SecurityReviewReport } from "./scoped-review.js";

/**
 * ITEM-88: the per-item Security snapshots (the pre-Code baseline and the
 * scoped review report) live in their own files under `reports/security/`.
 * The item in workflow.json keeps only a reference with the file's SHA-256, so
 * reading or rewriting the workflow no longer costs megabytes.
 */

/** Reference to `reports/security/ITEM-N.baseline.json`. */
export interface SecurityBaselineRef {
	/** Relative to the workspace data directory, with forward slashes. */
	path: string;
	/** SHA-256 of the file contents exactly as written. */
	sha256: string;
	fingerprint: string;
	capturedAt: string;
	complete: boolean;
}

/** Reference to `reports/security/ITEM-N.json`. */
export interface SecurityReviewRef {
	path: string;
	sha256: string;
	reportFingerprint: string;
	decision: SecurityReviewReport["decision"];
	reasonCode: SecurityReviewReport["reasonCode"];
	generatedAt: string;
}

/** What audit, operation results and the idempotency store keep instead of the whole report. */
export interface SecurityReviewSummary {
	decision: SecurityReviewReport["decision"];
	reasonCode: SecurityReviewReport["reasonCode"];
	findings: number;
	blockingFindings: number;
	generatedAt: string;
	reference: { path: string; sha256: string; reportFingerprint: string };
}

export type SnapshotReadFailure = "missing" | "hash-mismatch" | "unreadable";
export type SnapshotRead<T> = { ok: true; value: T } | { ok: false; failure: SnapshotReadFailure };

export function snapshotSha256(contents: string): string {
	return createHash("sha256").update(contents).digest("hex");
}

/** The exact bytes written for a snapshot; the reference hash is taken over this string. */
export function serializeSnapshot(value: unknown): string {
	return JSON.stringify(value, null, 2);
}

function assertItemId(itemId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(itemId))
		throw new Error(`SECURITY_SNAPSHOT_ITEM_ID_INVALID:${itemId}`);
}

export function baselineSnapshotPath(itemId: string): string {
	assertItemId(itemId);
	return `reports/security/${itemId}.baseline.json`;
}

export function reviewSnapshotPath(itemId: string): string {
	assertItemId(itemId);
	return `reports/security/${itemId}.json`;
}

/** Absolute location of a snapshot, refusing paths that leave `reports/security/`. */
export function resolveSnapshotPath(root: string, referencePath: string): string | null {
	if (typeof referencePath !== "string" || !referencePath || isAbsolute(referencePath))
		return null;
	const securityDir = resolve(getLetraDir(root), "reports", "security");
	const absolute = resolve(getLetraDir(root), referencePath);
	const rel = relative(securityDir, absolute);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return absolute;
}

export function baselineIsComplete(
	baseline: Pick<SecurityBaseline, "fileSnapshotComplete" | "dependencySnapshotComplete">,
): boolean {
	return baseline.fileSnapshotComplete === true && baseline.dependencySnapshotComplete === true;
}

export function buildBaselineSnapshot(
	itemId: string,
	baseline: SecurityBaseline,
): { contents: string; ref: SecurityBaselineRef } {
	const contents = serializeSnapshot(baseline);
	return {
		contents,
		ref: {
			path: baselineSnapshotPath(itemId),
			sha256: snapshotSha256(contents),
			fingerprint: baseline.fingerprint ?? "",
			capturedAt: baseline.capturedAt,
			complete: baselineIsComplete(baseline),
		},
	};
}

export function buildReviewSnapshot(
	itemId: string,
	report: SecurityReviewReport,
): { contents: string; ref: SecurityReviewRef } {
	const contents = serializeSnapshot(report);
	return {
		contents,
		ref: {
			path: reviewSnapshotPath(itemId),
			sha256: snapshotSha256(contents),
			reportFingerprint: report.reportFingerprint,
			decision: report.decision,
			reasonCode: report.reasonCode,
			generatedAt: report.generatedAt,
		},
	};
}

/** Reads a referenced snapshot and proves its bytes are the ones the reference hashed. */
export function readSnapshot<T>(
	root: string,
	ref: { path: string; sha256: string } | undefined,
): SnapshotRead<T> {
	if (!ref || typeof ref.sha256 !== "string" || !ref.sha256)
		return { ok: false, failure: "missing" };
	const file = resolveSnapshotPath(root, ref.path);
	if (!file) return { ok: false, failure: "unreadable" };
	let contents: string | null;
	try {
		contents = operationalStore(root).readDocument(
			relative(getLetraDir(root), file).split(sep).join("/"),
		);
	} catch {
		return { ok: false, failure: "unreadable" };
	}
	if (contents === null) return { ok: false, failure: "missing" };
	if (snapshotSha256(contents) !== ref.sha256) return { ok: false, failure: "hash-mismatch" };
	try {
		const value = JSON.parse(contents) as T;
		return value && typeof value === "object"
			? { ok: true, value }
			: { ok: false, failure: "unreadable" };
	} catch {
		return { ok: false, failure: "unreadable" };
	}
}

interface SnapshotCarrier {
	securityBaselineRef?: SecurityBaselineRef;
	securityReviewRef?: SecurityReviewRef;
}

export function readItemBaseline(
	root: string,
	item: SnapshotCarrier,
): SnapshotRead<SecurityBaseline> {
	return readSnapshot<SecurityBaseline>(root, item.securityBaselineRef);
}

export function readItemReview(
	root: string,
	item: SnapshotCarrier,
): SnapshotRead<SecurityReviewReport> {
	return readSnapshot<SecurityReviewReport>(root, item.securityReviewRef);
}

/** A baseline is "usable" (no need to capture again) when its reference says it is complete. */
export function isUsableBaselineRef(ref: SecurityBaselineRef | undefined): boolean {
	return Boolean(ref?.capturedAt && ref.complete === true);
}

export function summarizeSecurityReview(
	report: SecurityReviewReport,
	ref: SecurityReviewRef,
): SecurityReviewSummary {
	return {
		decision: report.decision,
		reasonCode: report.reasonCode,
		findings: report.findings.length,
		blockingFindings: report.blockingFindings.length,
		generatedAt: report.generatedAt,
		reference: { path: ref.path, sha256: ref.sha256, reportFingerprint: ref.reportFingerprint },
	};
}

/**
 * Snapshot files staged by an operation, keyed by the workflow object it is
 * about to save. `saveWorkflow` writes them together with workflow.json in one
 * workspace transaction, so a reference never lands without its file.
 */
const pendingWrites = new WeakMap<object, Map<string, string>>();

function stage(workflow: object, path: string, contents: string): void {
	const staged = pendingWrites.get(workflow) ?? new Map<string, string>();
	staged.set(path, contents);
	pendingWrites.set(workflow, staged);
}

export function stageItemBaseline(
	workflow: object,
	item: { id: string; securityBaselineRef?: SecurityBaselineRef },
	baseline: SecurityBaseline,
): SecurityBaselineRef {
	const snapshot = buildBaselineSnapshot(item.id, baseline);
	stage(workflow, snapshot.ref.path, snapshot.contents);
	item.securityBaselineRef = snapshot.ref;
	return snapshot.ref;
}

export function stageItemReview(
	workflow: object,
	item: { id: string; securityReviewRef?: SecurityReviewRef },
	report: SecurityReviewReport,
): SecurityReviewRef {
	const snapshot = buildReviewSnapshot(item.id, report);
	stage(workflow, snapshot.ref.path, snapshot.contents);
	item.securityReviewRef = snapshot.ref;
	return snapshot.ref;
}

export function stagedSnapshotWrites(workflow: object): ReadonlyMap<string, string> | undefined {
	return pendingWrites.get(workflow);
}

export function clearStagedSnapshotWrites(workflow: object): void {
	pendingWrites.delete(workflow);
}

/**
 * The transaction writes for the snapshot files an operation staged on
 * `workflow`, to be committed in the same workspace transaction as the
 * workflow.json that references them. Each write is checked against what the
 * file holds now (a new file, or a recapture over an earlier one).
 */
export function stagedSnapshotTransactionWrites(
	root: string,
	workflow: object,
): Array<{ path: string; expectedHash: string | null; contents: string }> {
	const dataDir = getLetraDir(root);
	return [...(pendingWrites.get(workflow) ?? [])].map(([path, contents]) => {
		const absolute = join(dataDir, path);
		const current = existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
		return {
			path: absolute,
			expectedHash: current === null ? null : snapshotSha256(current),
			contents,
		};
	});
}
