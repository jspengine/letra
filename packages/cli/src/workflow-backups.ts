import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLetraDir } from "./workspace/resolver.js";

/**
 * ITEM-88: every `saveWorkflow` copies the whole workflow.json to `backups/`.
 * New copies rotate: only the last `DEFAULT_BACKUP_RETENTION` are kept. The
 * copies made before this rotation existed (`workflow-<timestamp>.json`) are
 * never removed automatically; `letra backups prune` removes them, on request,
 * and `--dry-run` shows what would go first.
 */

export const DEFAULT_BACKUP_RETENTION = 20;

/** Copies made by the rotation (this feature onwards). */
const ROTATING_BACKUP = /^workflow-.+\.rotating\.json$/;
/** Copies made before the rotation existed. */
const LEGACY_BACKUP = /^workflow-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;

function backupDir(root: string): string {
	return join(getLetraDir(root), "backups");
}

/** `LETRA_BACKUP_KEEP` overrides the default of 20 for the rotation. */
export function backupRetention(): number {
	const configured = Number.parseInt(process.env.LETRA_BACKUP_KEEP ?? "", 10);
	return Number.isInteger(configured) && configured >= 1 ? configured : DEFAULT_BACKUP_RETENTION;
}

function timestamp(date: Date): string {
	return date.toISOString().replace(/[:.]/g, "-");
}

/** Copies the current workflow.json contents into `backups/` and rotates the copies made by the rotation. */
export function writeRotatingBackup(root: string, contents: string): void {
	const dir = backupDir(root);
	mkdirSync(dir, { recursive: true });
	// Two saves in the same millisecond must not overwrite each other.
	let moment = Date.now();
	while (existsSync(join(dir, `workflow-${timestamp(new Date(moment))}.rotating.json`)))
		moment += 1;
	writeFileSync(
		join(dir, `workflow-${timestamp(new Date(moment))}.rotating.json`),
		contents,
		"utf-8",
	);
	const rotating = readdirSync(dir)
		.filter((name) => ROTATING_BACKUP.test(name))
		.sort();
	for (const name of rotating.slice(0, Math.max(0, rotating.length - backupRetention()))) {
		try {
			unlinkSync(join(dir, name));
		} catch {
			/* a copy that cannot be removed now is removed by the next rotation */
		}
	}
}

/** The one-off copy taken before a migration rewrites workflow.json. Never rotated or pruned. */
export function writePreMigrationBackup(root: string, contents: string): string {
	const dir = backupDir(root);
	mkdirSync(dir, { recursive: true });
	let moment = Date.now();
	let name = `workflow-pre-snapshot-migration-${timestamp(new Date(moment))}.json`;
	while (existsSync(join(dir, name))) {
		moment += 1;
		name = `workflow-pre-snapshot-migration-${timestamp(new Date(moment))}.json`;
	}
	writeFileSync(join(dir, name), contents, "utf-8");
	return name;
}

export interface PruneBackupsOptions {
	/** How many of the newest copies to keep. */
	keep?: number;
	/** List what would remain and what would go, and delete nothing. */
	dryRun?: boolean;
}

export interface PruneBackupsResult {
	dryRun: boolean;
	keep: number;
	directory: string;
	kept: string[];
	removed: string[];
}

/** Removes all but the newest `keep` workflow backups (rotating and pre-rotation ones). Migration copies are not touched. */
export function pruneWorkflowBackups(
	root: string,
	options: PruneBackupsOptions = {},
): PruneBackupsResult {
	const keep = options.keep ?? DEFAULT_BACKUP_RETENTION;
	if (!Number.isInteger(keep) || keep < 1)
		throw new Error("BACKUP_KEEP_INVALID: --keep must be an integer of at least 1");
	const dir = backupDir(root);
	const names = existsSync(dir)
		? readdirSync(dir)
				.filter((name) => ROTATING_BACKUP.test(name) || LEGACY_BACKUP.test(name))
				.sort()
		: [];
	const removed = names.slice(0, Math.max(0, names.length - keep));
	const kept = names.slice(removed.length);
	const dryRun = options.dryRun === true;
	if (!dryRun) for (const name of removed) unlinkSync(join(dir, name));
	return { dryRun, keep, directory: dir, kept, removed };
}
