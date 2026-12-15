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
		if (this.isDuplicate(diagnosticId, files)) {
			return null;
		}

		const id = `${Date.now()}_${diagnosticId}`;
		const snapshot: Snapshot = {
			id,
			timestamp: new Date().toISOString(),
			diagnosticId,
			diagnosticTitle,
			files,
		};
		this.gate.writeFile(join(this.snapshotsDir, `${id}.json`), JSON.stringify(snapshot, null, 0), "utf-8");

		this.enforceMax();

		return id;
	}

	async restore(snapshotId: string): Promise<{ ok: boolean; restoredFiles: string[] }> {
		const filePath = join(this.snapshotsDir, `${snapshotId}.json`);
		if (!existsSync(filePath)) {
			return { ok: false, restoredFiles: [] };
		}
		const snapshot: Snapshot = JSON.parse(readFileSync(filePath, "utf-8"));
		const restoredFiles: string[] = [];
		for (const file of snapshot.files) {
			this.write(file.path, file.before);
			restoredFiles.push(file.path);
		}
		return { ok: true, restoredFiles };
	}

	async redo(snapshotId: string): Promise<{ ok: boolean; redoneFiles: string[] }> {
		const filePath = join(this.snapshotsDir, `${snapshotId}.json`);
		if (!existsSync(filePath)) {
			return { ok: false, redoneFiles: [] };
		}
		const snapshot: Snapshot = JSON.parse(readFileSync(filePath, "utf-8"));
		const redoneFiles: string[] = [];
		for (const file of snapshot.files) {
			this.write(file.path, file.after);
			redoneFiles.push(file.path);
		}
		return { ok: true, redoneFiles };
	}

	/**
	 * The workflow is state, not a file of the project: the diagnostics name it by the logical
	 * path `.letra/workflow.json`, and it goes back through the operational store (ITEM-141).
	 */
	private write(path: string, contents: string): void {
		if (path === WORKFLOW_DOCUMENT) {
			const workflow = JSON.parse(contents) as Workflow;
			operationalStore(this.rootDir).apply({ decide: () => ({ result: null, workflow }) });
			return;
		}
		this.gate.writeFile(join(this.rootDir, path), contents, "utf-8");
	}

	list(): Snapshot[] {
		if (!existsSync(this.snapshotsDir)) return [];
		return readdirSync(this.snapshotsDir)
			.filter((f) => f.endsWith(".json"))
			.map((f) => {
				const content = readFileSync(join(this.snapshotsDir, f), "utf-8");
				return JSON.parse(content) as Snapshot;
			})
			.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
	}

	private isDuplicate(
		diagnosticId: string,
		files: { path: string; before: string; after: string }[],
	): boolean {
		const last = this.getLastForDiagnostic(diagnosticId);
		if (!last) return false;
		if (last.files.length !== files.length) return false;
		for (let i = 0; i < files.length; i++) {
			if (last.files[i]?.after !== files[i]?.after) return false;
		}
		return true;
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
