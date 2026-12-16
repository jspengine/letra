import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getLetraDir } from "../workspace/resolver.js";
import type { Workflow } from "../commands/flow-init.js";
import { operationalStore } from "../storage/index.js";
import type { WriteGate } from "../write-gate/index.js";
import { writeGateFor } from "../write-gate/workspace.js";
import type { Snapshot } from "./types.js";

/** The logical name diagnostics give the workflow in a fix; it is never a file on disk. */
const WORKFLOW_DOCUMENT = ".letra/workflow.json";

/** Store documents (in `letra.db`) holding what a fix changed in the workflow. */
const STATE_DOCUMENTS = "diagnostics/snapshots";

/**
 * A field before and after; an absent side means the field did not exist. A field
 * that is an object on both sides (e.g. `specLinks`) keeps only its changed keys,
 * in `fields`, so undoing one link does not undo another.
 */
interface FieldChange {
	before?: unknown;
	after?: unknown;
	fields?: Record<string, FieldChange>;
	/**
	 * ITEM-141 AC13: with `fields`, the side on which the object did not exist (the
	 * fix created or removed the whole map). Going to that side removes the object
	 * only when none of its keys is left, so keys added by others survive.
	 */
	absent?: "before" | "after";
}

/**
 * ITEM-141 AC11: what a fix changed in the workflow, never the workflow itself.
 * An item the fix created or deleted is kept whole on the side where it existed;
 * an item it edited keeps only the fields it changed.
 */
interface WorkflowChange {
	items: { id: string; before?: Workflow["items"][number]; after?: Workflow["items"][number]; fields?: Record<string, FieldChange> }[];
	fields: Record<string, FieldChange>;
}

/** Workflow fields that are not part of a fix: bookkeeping of every write. */
const IGNORED_WORKFLOW_FIELDS = new Set(["items", "updatedAt"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function same(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function fieldChanges(before: Record<string, unknown>, after: Record<string, unknown>, ignored = new Set<string>()): Record<string, FieldChange> {
	const changes: Record<string, FieldChange> = {};
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (ignored.has(key) || same(before[key], after[key])) continue;
		const was = before[key];
		const is = after[key];
		const objectOrAbsent = (value: unknown) => value === undefined || isPlainObject(value);
		if ((isPlainObject(was) || isPlainObject(is)) && objectOrAbsent(was) && objectOrAbsent(is)) {
			const change: FieldChange = {
				fields: fieldChanges((was ?? {}) as Record<string, unknown>, (is ?? {}) as Record<string, unknown>),
			};
			if (was === undefined) change.absent = "before";
			if (is === undefined) change.absent = "after";
			changes[key] = change;
			continue;
		}
		const change: FieldChange = {};
		if (before[key] !== undefined) change.before = before[key];
		if (after[key] !== undefined) change.after = after[key];
		changes[key] = change;
	}
	return changes;
}

function workflowChange(before: Workflow, after: Workflow): WorkflowChange {
	const items: WorkflowChange["items"] = [];
	const beforeItems = new Map(before.items.map((item) => [item.id, item]));
	const afterItems = new Map(after.items.map((item) => [item.id, item]));
	for (const id of new Set([...beforeItems.keys(), ...afterItems.keys()])) {
		const was = beforeItems.get(id);
		const is = afterItems.get(id);
		if (!was) items.push({ id, after: is });
		else if (!is) items.push({ id, before: was });
		else {
			const fields = fieldChanges(was as unknown as Record<string, unknown>, is as unknown as Record<string, unknown>);
			if (Object.keys(fields).length > 0) items.push({ id, fields });
		}
	}
	return {
		items,
		fields: fieldChanges(
			before as unknown as Record<string, unknown>,
			after as unknown as Record<string, unknown>,
			IGNORED_WORKFLOW_FIELDS,
		),
	};
}

function setField(target: Record<string, unknown>, key: string, change: FieldChange, side: "before" | "after"): void {
	if (change.fields) {
		const nested = isPlainObject(target[key]) ? target[key] : {};
		for (const [inner, field] of Object.entries(change.fields)) setField(nested, inner, field, side);
		if (change.absent === side && Object.keys(nested).length === 0) delete target[key];
		else target[key] = nested;
		return;
	}
	if (side in change) target[key] = structuredClone(change[side]);
	else delete target[key];
}

function applyWorkflowChange(workflow: Workflow, change: WorkflowChange, side: "before" | "after"): void {
	for (const [key, field] of Object.entries(change.fields))
		setField(workflow as unknown as Record<string, unknown>, key, field, side);
	for (const entry of change.items) {
		const index = workflow.items.findIndex((item) => item.id === entry.id);
		if (entry.fields) {
			// An item deleted since the fix stays deleted.
			if (index < 0) continue;
			const item = workflow.items[index] as unknown as Record<string, unknown>;
			for (const [key, field] of Object.entries(entry.fields)) setField(item, key, field, side);
			continue;
		}
		const wanted = entry[side];
		if (wanted && index < 0) workflow.items.push(structuredClone(wanted));
		else if (!wanted && index >= 0) workflow.items.splice(index, 1);
	}
	workflow.updatedAt = new Date().toISOString();
}

/** One side of a change, for display: the changed items and fields as they were or became. */
function changeSide(change: WorkflowChange, side: "before" | "after"): Record<string, unknown> {
	const items = change.items.flatMap((entry) => {
		if (!entry.fields) return entry[side] ? [entry[side]] : [];
		return [{ id: entry.id, ...fieldsSide(entry.fields, side) }];
	});
	return { ...fieldsSide(change.fields, side), items };
}

function fieldsSide(fields: Record<string, FieldChange>, side: "before" | "after"): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(fields)) {
		if (field.fields) {
			if (field.absent !== side) out[key] = fieldsSide(field.fields, side);
		}
		else if (side in field) out[key] = field[side];
	}
	return out;
}

const SNAPSHOTS_DIR = "snapshots";
const MAX_SNAPSHOTS = 20;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class SnapshotStore {
	private rootDir: string;
	private snapshotsDir: string;
	private gate: WriteGate;

	constructor(rootDir: string) {
		this.rootDir = rootDir;
		this.snapshotsDir = join(getLetraDir(rootDir), SNAPSHOTS_DIR);
		this.gate = writeGateFor(rootDir);
		if (!existsSync(this.snapshotsDir)) this.gate.mkdir(this.snapshotsDir);
		this.cleanup();
		this.enforceMax();
	}

	async save(
		diagnosticId: string,
		diagnosticTitle: string,
		files: { path: string; before: string; after: string }[],
	): Promise<string | null> {
		// ITEM-141 AC11: the workflow is operational state. The snapshot file keeps the
		// project files; what the fix changed in the workflow goes to the store, as a
		// change (items and fields), never as the whole workflow.
		const workflowFile = files.find((file) => file.path === WORKFLOW_DOCUMENT);
		const projectFiles = files.filter((file) => file.path !== WORKFLOW_DOCUMENT);
		const change = workflowFile
			? workflowChange(JSON.parse(workflowFile.before) as Workflow, JSON.parse(workflowFile.after) as Workflow)
			: null;
		const changeContents = change ? JSON.stringify(change) : null;
		if (this.isDuplicate(diagnosticId, projectFiles, changeContents)) {
			return null;
		}

		const id = `${Date.now()}_${diagnosticId}`;
		const snapshot: Snapshot = {
			id,
			timestamp: new Date().toISOString(),
			diagnosticId,
			diagnosticTitle,
			files: projectFiles,
		};
		if (change && changeContents) {
			const document = `${STATE_DOCUMENTS}/${id}.json`;
			operationalStore(this.rootDir).apply({
				decide: () => ({ result: null, documents: { [document]: changeContents } }),
			});
			snapshot.state = { document, itemIds: change.items.map((item) => item.id) };
		}
		this.gate.writeFile(join(this.snapshotsDir, `${id}.json`), JSON.stringify(snapshot, null, 0), "utf-8");

		this.enforceMax();

		return id;
	}

	async restore(snapshotId: string): Promise<{ ok: boolean; restoredFiles: string[] }> {
		const applied = this.apply(snapshotId, "before");
		return { ok: applied.ok, restoredFiles: applied.files };
	}

	async redo(snapshotId: string): Promise<{ ok: boolean; redoneFiles: string[] }> {
		const applied = this.apply(snapshotId, "after");
		return { ok: applied.ok, redoneFiles: applied.files };
	}

	/**
	 * Undo (`before`) or redo (`after`) of a snapshot. A legacy snapshot that still
	 * carries the workflow as a file has that entry ignored (no migration), and a
	 * workflow change whose store document is gone fails instead of reporting success.
	 */
	private apply(snapshotId: string, side: "before" | "after"): { ok: boolean; files: string[] } {
		const filePath = join(this.snapshotsDir, `${snapshotId}.json`);
		if (!existsSync(filePath)) return { ok: false, files: [] };
		const snapshot: Snapshot = JSON.parse(readFileSync(filePath, "utf-8"));
		if (snapshot.state && !operationalStore(this.rootDir).readDocument(snapshot.state.document))
			return { ok: false, files: [] };
		const files: string[] = [];
		for (const file of snapshot.files) {
			if (file.path === WORKFLOW_DOCUMENT) continue;
			this.write(file.path, file[side]);
			files.push(file.path);
		}
		if (snapshot.state && this.applyStateChange(snapshot.state.document, side)) files.push(WORKFLOW_DOCUMENT);
		return { ok: true, files };
	}

	/** Project files go back through the write gate; the workflow never comes from a file. */
	private write(path: string, contents: string): void {
		if (path === WORKFLOW_DOCUMENT) return;
		this.gate.writeFile(join(this.rootDir, path), contents, "utf-8");
	}

	/**
	 * ITEM-141 AC11: undo (`before`) or redo (`after`) of the fix's change, applied
	 * inside one store transaction on the workflow as it is now. Only the items and
	 * fields the fix changed are touched; later changes elsewhere are kept.
	 */
	private applyStateChange(document: string, side: "before" | "after"): boolean {
		const store = operationalStore(this.rootDir);
		const contents = store.readDocument(document);
		if (!contents) return false;
		const change = JSON.parse(contents) as WorkflowChange;
		return store.apply({
			decide: (current) => {
				if (!current.workflow) return { result: false };
				const workflow = structuredClone(current.workflow);
				applyWorkflowChange(workflow, change, side);
				return { result: true, workflow };
			},
		});
	}

	list(): Snapshot[] {
		if (!existsSync(this.snapshotsDir)) return [];
		return readdirSync(this.snapshotsDir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => {
				const content = readFileSync(join(this.snapshotsDir, f), "utf-8");
				return this.withStateForDisplay(JSON.parse(content) as Snapshot);
			})
			.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
	}

	/**
	 * The board shows a fix as files with before and after. The workflow part is read
	 * from the store and shown as the items the fix changed, before and after.
	 */
	private withStateForDisplay(snapshot: Snapshot): Snapshot {
		if (!snapshot.state) return snapshot;
		const contents = operationalStore(this.rootDir).readDocument(snapshot.state.document);
		if (!contents) return snapshot;
		const change = JSON.parse(contents) as WorkflowChange;
		return {
			...snapshot,
			files: [
				...snapshot.files,
				{
					path: WORKFLOW_DOCUMENT,
					before: JSON.stringify(changeSide(change, "before"), null, 2),
					after: JSON.stringify(changeSide(change, "after"), null, 2),
				},
			],
		};
	}

	private isDuplicate(
		diagnosticId: string,
		files: { path: string; before: string; after: string }[],
		changeContents: string | null,
	): boolean {
		const last = this.getLastForDiagnostic(diagnosticId);
		if (!last) return false;
		if (last.files.length !== files.length) return false;
		for (let i = 0; i < files.length; i++) {
			if (last.files[i]?.after !== files[i]?.after) return false;
		}
		const lastChange = last.state
			? operationalStore(this.rootDir).readDocument(last.state.document)
			: null;
		return lastChange === changeContents;
	}

	private getLastForDiagnostic(diagnosticId: string): Snapshot | null {
		if (!existsSync(this.snapshotsDir)) return null;
		const entries = readdirSync(this.snapshotsDir).filter(
			(f) => f.endsWith(".json") && f.includes(`_${diagnosticId}`),
		);
		if (entries.length === 0) return null;
		entries.sort().reverse();
		try {
			const content = readFileSync(join(this.snapshotsDir, entries[0]), "utf-8");
			return JSON.parse(content) as Snapshot;
		} catch {
			return null;
		}
	}

	private enforceMax(): void {
		if (!existsSync(this.snapshotsDir)) return;
		const entries = readdirSync(this.snapshotsDir)
			.filter((f) => f.endsWith(".json"))
			.sort();
		while (entries.length > MAX_SNAPSHOTS) {
			const oldest = entries.shift();
			if (oldest) {
				this.gate.remove(join(this.snapshotsDir, oldest));
			}
		}
	}

	private cleanup(): void {
		if (!existsSync(this.snapshotsDir)) return;
		const cutoff = Date.now() - TTL_MS;
		for (const file of readdirSync(this.snapshotsDir)) {
			if (!file.endsWith(".json")) continue;
			try {
				const filePath = join(this.snapshotsDir, file);
				const snapshot: Snapshot = JSON.parse(readFileSync(filePath, "utf-8"));
				if (new Date(snapshot.timestamp).getTime() < cutoff) {
					this.gate.remove(filePath);
				}
			} catch {
				/* skip corrupt files */
			}
		}
	}
}
