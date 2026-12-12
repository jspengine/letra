/**
 * ITEM-140 AC4: `letra inspect` and `letra export` read the operational state
 * through the store interface, never through its files, so they answer the
 * same with any adapter (files today, SQLite in 130.6).
 */
import { resolve } from "node:path";
import { Command } from "commander";
import { isRunActiveForDirection } from "../execution-runs/store.js";
import { operationalStore } from "../storage/index.js";
import { hasLiveClaim } from "../work-queue/select.js";

export interface StateInspection {
	revision: string;
	workflow: { name: string; stages: number; items: number } | null;
	claims: Array<{ itemId: string; claimedBy: string; expiresAt: string | null }>;
	runs: { total: number; active: number };
	audit: {
		entries: number;
		last: { timestamp: string; action: string; itemId: string | null } | null;
	};
}

/** A summary of the operational state: revision, live claims, Runs and audit. Read-only. */
export function inspectState(root: string, now = Date.now()): StateInspection {
	const store = operationalStore(root);
	const snapshot = store.read();
	const audit = store.audit();
	const last = audit.reduce<(typeof audit)[number] | null>(
		(latest, entry) => (!latest || entry.timestamp >= latest.timestamp ? entry : latest),
		null,
	);
	const workflow = snapshot.workflow;
	return {
		revision: snapshot.revision,
		workflow: workflow
			? {
					name: workflow.name,
					stages: workflow.stages?.length ?? 0,
					items: workflow.items?.length ?? 0,
				}
			: null,
		claims: (workflow?.items ?? [])
			.filter((item) => hasLiveClaim(item, now))
			.map((item) => ({
				itemId: item.id,
				claimedBy: item.claimedBy ?? "",
				expiresAt: item.claimExpiresAt ?? null,
			})),
		runs: {
			total: snapshot.runs.length,
			active: snapshot.runs.filter((run) => isRunActiveForDirection(run, now)).length,
		},
		audit: {
			entries: audit.length,
			last: last
				? { timestamp: last.timestamp, action: last.action, itemId: last.itemId }
				: null,
		},
	};
}

export interface StateExport {
	schemaVersion: 1;
	revision: string;
	workflow: unknown;
	runs: unknown[];
	audit?: unknown[];
}

/** The whole operational state as one JSON document, with its revision. */
export function exportState(root: string, options: { audit?: boolean } = {}): StateExport {
	const store = operationalStore(root);
	const snapshot = store.read();
	return {
		schemaVersion: 1,
		revision: snapshot.revision,
		workflow: snapshot.workflow,
		runs: snapshot.runs,
		...(options.audit ? { audit: store.audit() } : {}),
	};
}

function renderInspection(value: StateInspection): string {
	const lines = [`revision: ${value.revision}`];
	if (!value.workflow) lines.push("workflow: none");
	else
		lines.push(
			`workflow: ${value.workflow.name} (${value.workflow.stages} stages, ${value.workflow.items} items)`,
		);
	lines.push(`claims: ${value.claims.length}`);
	for (const claim of value.claims)
		lines.push(
			`  ${claim.itemId} by ${claim.claimedBy}${claim.expiresAt ? ` until ${claim.expiresAt}` : ""}`,
		);
	lines.push(`runs: ${value.runs.total} (${value.runs.active} active)`);
	lines.push(
		`audit: ${value.audit.entries} entries${value.audit.last ? `, last ${value.audit.last.action} at ${value.audit.last.timestamp}` : ""}`,
	);
	return lines.join("\n");
}

export function inspectCommand(): Command {
	return new Command("inspect")
		.description(
			"Summary of the workspace state: revision, live claims, Runs and audit (read-only)",
		)
		.option("--json", "Output as JSON")
		.action((options: { json?: boolean }) => {
			const value = inspectState(resolve(process.cwd()));
			console.log(options.json ? JSON.stringify(value, null, 2) : renderInspection(value));
		});
}

export function exportCommand(): Command {
	return new Command("export")
		.description(
			"Export the workspace state (workflow and Runs, with its revision) as JSON to stdout",
		)
		.option("--audit", "Include the audit trail")
		.option("--minified", "Output JSON without indentation")
		.action((options: { audit?: boolean; minified?: boolean }) => {
			const value = exportState(resolve(process.cwd()), { audit: options.audit });
			console.log(options.minified ? JSON.stringify(value) : JSON.stringify(value, null, 2));
		});
}
