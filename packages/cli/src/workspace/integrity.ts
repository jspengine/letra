import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveWorkspaceRoot, type WorkspaceResolution } from "./resolver.js";

const VOLATILE_KEYS = new Set([
	"updatedAt",
	"createdAt",
	"claimedAt",
	"claimExpiresAt",
	"claimRevision",
	"claimTtlMinutes",
	"activityStartedAt",
	"lastHeartbeatAt",
	"lastFailure",
	"validation",
]);

export interface WorkspaceDrift {
	code: "WORKSPACE_PROJECTION_DRIFT";
	class: "projection";
	paths: string[];
	leftHash: string | null;
	rightHash: string | null;
	recovery: string;
}

export interface WorkspaceIntegrityReport {
	ok: boolean;
	code: "WORKSPACE_OK" | "WORKSPACE_DRIFT";
	resolution: {
		workspaceDir: string;
		workspaceRoot: string;
		locationPath: string;
		mode: WorkspaceResolution["type"];
	};
	pathsTried: string[];
	drifts: WorkspaceDrift[];
}

function normalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalize);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.filter(([key]) => !VOLATILE_KEYS.has(key))
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entry]) => [key, normalize(entry)]),
		);
	}
	return typeof value === "string" ? value.replace(/\r\n?/g, "\n") : value;
}

export function normalizedHash(path: string): string | null {
	if (!existsSync(path)) return null;
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	let value: unknown = raw.replace(/\r\n?/g, "\n");
	try {
		value = normalize(JSON.parse(String(value)));
	} catch {
		// Markdown and link files retain their normalized text representation.
	}
	return createHash("sha256")
		.update(JSON.stringify(value) ?? "")
		.digest("hex");
}

export function inspectWorkspaceIntegrity(root: string): WorkspaceIntegrityReport {
	const resolution = resolveWorkspaceRoot(resolve(root));
	const canonicalWorkflow = join(resolution.workspaceDir, "workflow.json");
	const localWorkflow = join(resolution.locationPath, ".letra", "workflow.json");
	const pathsTried = [canonicalWorkflow, localWorkflow];
	const drifts: WorkspaceDrift[] = [];

	if (existsSync(localWorkflow) && existsSync(canonicalWorkflow)) {
		const leftHash = normalizedHash(localWorkflow);
		const rightHash = normalizedHash(canonicalWorkflow);
		if (leftHash !== rightHash) {
			drifts.push({
				code: "WORKSPACE_PROJECTION_DRIFT",
				class: "projection",
				paths: [localWorkflow, canonicalWorkflow],
				leftHash,
				rightHash,
				recovery: "letra sync --mirror workspace-to-location --dry-run --backup",
			});
		}
	}

	return {
		ok: drifts.length === 0,
		code: drifts.length === 0 ? "WORKSPACE_OK" : "WORKSPACE_DRIFT",
		resolution: {
			workspaceDir: resolution.workspaceDir,
			workspaceRoot: resolution.workspaceRoot,
			locationPath: resolution.locationPath,
			mode: resolution.type,
		},
		pathsTried,
		drifts,
	};
}
