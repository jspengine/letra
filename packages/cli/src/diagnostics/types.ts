export interface DiagnosticResult {
	id: string;
	type: "info" | "warning" | "error";
	title: string;
	description: string;
	certainty: number;
	detector: string;
	devOnly?: boolean;
	autoFix?: () => Promise<DiagnosticFix>;
}

export interface DiagnosticFix {
	files: { path: string; before: string; after: string }[];
	snapshotId: string;
}

export interface Snapshot {
	id: string;
	timestamp: string;
	diagnosticId: string;
	diagnosticTitle: string;
	files: { path: string; before: string; after: string }[];
	/**
	 * ITEM-141 AC11: when the fix changed the workflow, the key of the store
	 * document (in `letra.db`) that holds only what it changed, and the ids of
	 * the items it touched. The snapshot file never carries the workflow.
	 */
	state?: { document: string; itemIds: string[] };
}

export interface Detector {
	name: string;
	devOnly?: boolean;
	run: (rootDir: string) => Promise<DiagnosticResult[]>;
}
