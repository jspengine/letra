/**
 * The workflow file of the file adapter: reading with the read-time
 * normalisations and the one-off migrations of older layouts (targets to
 * locations, ITEM-88 embedded snapshots). Only the file adapter calls this.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { normalizeStageZone } from "@letra/types";
import type { Workflow, WorkflowLocation } from "../../commands/flow-init.js";
import { getLetraDir } from "../../workspace/resolver.js";
import { externalizeSnapshots, hasEmbeddedSnapshots } from "./snapshot-migration.js";
import { writePreMigrationBackup, writeRotatingBackup } from "./workflow-backups.js";
import {
	commitWorkspaceTransaction,
	withWorkspaceTransactionLockSync,
} from "./workspace-transaction.js";

export function workflowFilePath(root: string): string {
	return join(getLetraDir(root), "workflow.json");
}

export function normalizedPath(path: string): string {
	return path.replace(/\\/g, "/");
}

export function locationLabel(path: string, fallback: string): string {
	const name = basename(normalizedPath(path));
	return name || fallback;
}

export function migrateTargetsToLocations(workflow: Workflow): {
	workflow: Workflow;
	migrated: boolean;
} {
	let migrated = false;
	const locations: WorkflowLocation[] = Array.isArray(workflow.locations)
		? workflow.locations.map((location, index) => ({
				id: location.id || `loc-${index + 1}`,
				path: normalizedPath(location.path),
				label: location.label || locationLabel(location.path, `Projeto ${index + 1}`),
				adapters: Array.isArray(location.adapters) ? [...new Set(location.adapters)] : [],
			}))
		: [];

	if (Array.isArray(workflow.locations)) {
		migrated = workflow.locations.some(
			(location, index) =>
				location.path !== locations[index]?.path ||
				location.label !== locations[index]?.label ||
				!Array.isArray(location.adapters),
		);
	}

	const byPath = new Map(locations.map((location) => [normalizedPath(location.path), location]));
	if (Array.isArray(workflow.targets) && workflow.targets.length > 0) {
		for (const target of workflow.targets) {
			const targetPath = normalizedPath(target.path);
			const targetAdapters = Array.isArray(target.adapters) ? target.adapters : [];
			const existing = byPath.get(targetPath);
			if (existing) {
				existing.adapters = [...new Set([...existing.adapters, ...targetAdapters])];
			} else {
				const location: WorkflowLocation = {
					id: target.id?.replace(/^target-/, "loc-") || `loc-${locations.length + 1}`,
					path: targetPath,
					label: locationLabel(targetPath, `Projeto ${locations.length + 1}`),
					adapters: [...new Set(targetAdapters)],
				};
				locations.push(location);
				byPath.set(targetPath, location);
			}
		}
		workflow.targets = undefined;
		migrated = true;
	}

	if (Array.isArray(workflow.locations) || migrated) {
		workflow.locations = locations;
	}

	return { workflow, migrated };
}

export function sha256Text(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Parses workflow.json and applies the read-time normalisations (no file is written). */
export function parseWorkflow(text: string): Workflow {
	const workflow = JSON.parse(text) as Workflow;
	// ITEM-69: readers compare only the four zones; old values are read as
	// new ones here, without a migration of the file.
	if (Array.isArray(workflow.stages))
		for (const stage of workflow.stages) {
			const zone = normalizeStageZone(stage.zone);
			if (zone) stage.zone = zone;
		}
	return workflow;
}

/**
 * Rewrites workflow.json after a migration: under the workspace lock, with a
 * backup first, the snapshot files written and verified before the item
 * references replace them (ITEM-88), and the workflow replaced atomically with a
 * hash check against the contents the migration started from.
 */
function migrateWorkflowFile(root: string, filePath: string): Workflow {
	return withWorkspaceTransactionLockSync(root, () => {
		// Read again under the lock: another process may have migrated meanwhile.
		const raw = readFileSync(filePath, "utf-8");
		const workflow = parseWorkflow(raw);
		const targets = migrateTargetsToLocations(workflow);
		const embedded = hasEmbeddedSnapshots(workflow);
		if (!targets.migrated && !embedded) return workflow;
		if (embedded) writePreMigrationBackup(root, raw);
		else writeRotatingBackup(root, raw);
		if (embedded) externalizeSnapshots(root, workflow);
		if (targets.migrated) workflow.updatedAt = new Date().toISOString();
		commitWorkspaceTransaction(root, {
			transactionId: randomUUID(),
			writes: [
				{
					path: filePath,
					expectedHash: sha256Text(raw),
					contents: JSON.stringify(workflow, null, 2),
				},
			],
			validate: () => {},
		});
		return workflow;
	});
}

/** The workflow as stored, migrated on first read when an older layout is found. Null when absent or unreadable. */
export function readWorkflowFile(root: string): Workflow | null {
	const filePath = workflowFilePath(root);
	if (!existsSync(filePath)) return null;
	let workflow: Workflow;
	try {
		workflow = parseWorkflow(readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
	try {
		const needsTargets = Array.isArray(workflow.targets) && workflow.targets.length > 0;
		const needsLocations =
			Array.isArray(workflow.locations) &&
			workflow.locations.some(
				(location) =>
					!Array.isArray(location.adapters) ||
					location.path !== normalizedPath(location.path),
			);
		if (!needsTargets && !needsLocations && !hasEmbeddedSnapshots(workflow)) return workflow;
		return migrateWorkflowFile(root, filePath);
	} catch {
		// The migration could not run now (a busy lock, a read-only disk): the
		// file is untouched and the next load tries again. Readers get the
		// workflow as parsed, with the location migration applied in memory.
		return migrateTargetsToLocations(workflow).workflow;
	}
}

/**
 * ITEM-78: primaryItemId is gone. A workflow written by an older version may still
 * carry it; it is ignored on read and dropped on the next write.
 */
export function serializeWorkflow(workflow: Workflow): string {
	const { primaryItemId: _ignored, ...rest } = workflow as Workflow & { primaryItemId?: string };
	return JSON.stringify(rest, null, 2);
}
