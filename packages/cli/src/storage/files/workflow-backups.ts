import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLetraDir } from "../../workspace/resolver.js";

/**
 * ITEM-88: every `saveWorkflow` copies the whole workflow.json to `backups/`.
 * New copies rotate: only the last `DEFAULT_BACKUP_RETENTION` are kept.
 *
 * ITEM-97 AC6: the copies made before the rotation existed (`workflow-<timestamp>.json`)
 * count in the same limit, so a workspace that already has hundreds of them converges
 * to the newest N on the next save. Migration snapshots are never touched, and a copy
 * the workspace still points to (see `isReferenced`) is never removed.
 * `letra backups prune --dry-run` shows what would go.
 */

export const DEFAULT_BACKUP_RETENTION = 20;

/** Copies made by the rotation (this feature onwards). */
const ROTATING_BACKUP = /^workflow-.+\.rotating\.json$/;
/** Copies made before the rotation existed. */
const LEGACY_BACKUP = /^workflow-\d{4}-\d{2}-\d{2}T[\d-]+Z\.json$/;

/** The sortable moment a copy was taken, from either naming scheme. */
function momentOf(name: string): string {
	return name.replace(/\.rotating\.json$/, ".json");
}

/**
 * What the workspace says about its own backups: workflow.json, the legacy session log and
 * the newest daily session-log files. Read once per rotation, and only when there is
 * something to remove.
 */
function referenceCorpus(root: string): string {
	const dir = getLetraDir(root);
	const files = [join(dir, "workflow.json"), join(dir, "session-log.json")];
	try {
		const logDir = join(dir, "session-log");
		const daily: string[] = [];
		for (const year of existsSync(logDir) ? readdirSync(logDir) : [])
			for (const month of readdirSync(join(logDir, year)))
				for (const day of readdirSync(join(logDir, year, month))) daily.push(join(logDir, year, month, day));
		files.push(...daily.sort().slice(-50));
	} catch {
		// no readable daily log: the other sources still count
	}
	let corpus = "";
	for (const file of files) {
		try {
			if (existsSync(file)) corpus += `${readFileSync(file, "utf8")}\n`;
		} catch {
			// unreadable: treated as not referencing anything
		}
	}
	return corpus;
}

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
	const copies = readdirSync(dir)
		.filter((name) => ROTATING_BACKUP.test(name) || LEGACY_BACKUP.test(name))
		.sort((a, b) => momentOf(a).localeCompare(momentOf(b)));
	const doomed = copies.slice(0, Math.max(0, copies.length - backupRetention()));
	const corpus = doomed.length > 0 ? referenceCorpus(root) : "";
	for (const name of doomed) {
		if (corpus.includes(name)) continue;
		try {
			unlinkSync(join(dir, name));
		} catch {
			/* a copy that cannot be removed now is removed by the next rotation */
		}
	}
	tidyWorkspaceRoot(root);
}

/** `workspace - Copia.json`, `workspace - Copy (2).json`: what an OS file manager leaves behind. */
const STRAY_COPY = /^workspace - (c[oó]pia|copy)( \(\d+\))?\.json$/i;

/**
 * ITEM-97 AC6: no stray copies of workspace.json and no empty folders at the root of the
 * workspace data dir. Everything Letra needs there it creates again when it writes.
 */
export function tidyWorkspaceRoot(root: string): { removedFiles: string[]; removedDirs: string[] } {
	const dir = getLetraDir(root);
	const removedFiles: string[] = [];
	const removedDirs: string[] = [];
	if (!existsSync(dir)) return { removedFiles, removedDirs };
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		try {
			const info = statSync(path);
			if (info.isFile() && STRAY_COPY.test(name)) {
				unlinkSync(path);
				removedFiles.push(name);
			} else if (info.isDirectory() && readdirSync(path).length === 0) {
				rmdirSync(path);
				removedDirs.push(name);
			}
		} catch {
			/* in use or already gone: the next save tidies it */
		}
	}
	return { removedFiles, removedDirs };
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
	const ordered = names.sort((a, b) => momentOf(a).localeCompare(momentOf(b)));
	const candidates = ordered.slice(0, Math.max(0, ordered.length - keep));
	const corpus = candidates.length > 0 ? referenceCorpus(root) : "";
	const removed = candidates.filter((name) => !corpus.includes(name));
	const kept = ordered.filter((name) => !removed.includes(name));
	const dryRun = options.dryRun === true;
	if (!dryRun) for (const name of removed) unlinkSync(join(dir, name));
	return { dryRun, keep, directory: dir, kept, removed };
}
