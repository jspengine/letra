import {
	existsSync,
	mkdirSync,
	readdirSync,
	copyFileSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import crypto from "node:crypto";

export function getLetraDir(): string {
	return join(homedir(), ".letra");
}

export function getWorkspacesDir(): string {
	return join(getLetraDir(), "workspaces");
}

/** The harness of a workspace: `<workspace>/harness`. There is no harness outside a workspace. */
export function getHarnessDir(workspaceDir: string): string {
	return join(workspaceDir, "harness");
}

export function getWorkspacePath(name: string): string {
	return join(getWorkspacesDir(), name);
}

import type { Workflow } from "../commands/flow-init.js";
import { createSqliteStore } from "../storage/sqlite/sqlite-store.js";
import { getDefaultHarnessSource, isHarnessDir } from "./resolution.js";
import { governanceSkeleton } from "./governance-skeleton.js";

export const CANONICAL_WORKSPACE_DIRS = [
	"harness",
	"specs",
	"decisions",
	"memories",
	"operations",
	"session-log",
	"reports",
	"cache",
] as const;

/** `letra.db` holds the operational state (ITEM-141); there is no workflow.json, runs.json or session-log.json. */
export const CANONICAL_WORKSPACE_FILES = [
	"letra.db",
	"workspace.json",
	"context.md",
	"constitution.md",
	"constraints.md",
	"glossary.md",
] as const;

/** The only folder `~/.letra` ever holds directly is `workspaces/`. */
export function ensureLetraDirs(): void {
	mkdirSync(getWorkspacesDir(), { recursive: true });
}

export interface WorkspaceInfo {
	id: string;
	name: string;
	createdAt: string;
	templateId: string;
	/** Same value as `templateId`; the name 130.1 gives the field in `workspace.json`. */
	template: string;
	harnessVersion: string;
	/** Folders and repositories of the workspace (130.1). Starts empty: nothing is registered implicitly. */
	folders: Array<{ name: string; path: string; remote?: string }>;
}

function copyDir(src: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	for (const entry of readdirSync(src, { withFileTypes: true })) {
		const s = join(src, entry.name);
		const d = join(dest, entry.name);
		if (entry.isDirectory()) {
			copyDir(s, d);
		} else {
			copyFileSync(s, d);
		}
	}
}

export function slugifyWorkspaceName(input: string): string {
	return (
		input
			.toLowerCase()
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 64) || "workspace"
	);
}

export function ensureExternalWorkspaceLayout(
	workspaceDir: string,
	defaults?: {
		workspace?: Record<string, unknown>;
		workflow?: Record<string, unknown>;
	},
): void {
	mkdirSync(workspaceDir, { recursive: true });
	for (const dir of CANONICAL_WORKSPACE_DIRS) {
		mkdirSync(join(workspaceDir, dir), { recursive: true });
	}

	const fallbackFiles: Record<string, string> = {
		"workspace.json": JSON.stringify(defaults?.workspace ?? {}, null, 2),
		...governanceSkeleton(),
	};
	for (const file of CANONICAL_WORKSPACE_FILES) {
		if (file === "letra.db") continue;
		const path = join(workspaceDir, file);
		if (!existsSync(path)) writeFileSync(path, fallbackFiles[file] as string, "utf-8");
	}
	createStateDatabase(workspaceDir, (defaults?.workflow as unknown as Workflow | undefined) ?? undefined);
}

/**
 * ITEM-141: a workspace is born with its `letra.db`, holding the initial workflow. A
 * workspace that already keeps its state in files (an older one) is left as it is: there
 * is no migration, and a database next to the files would hide them.
 */
function createStateDatabase(workspaceDir: string, initial?: Workflow): void {
	const database = join(workspaceDir, "letra.db");
	if (existsSync(database) || existsSync(join(workspaceDir, "workflow.json"))) return;
	const now = new Date().toISOString();
	const workflow: Workflow = initial ?? {
		version: "1.0",
		name: "Workspace",
		createdAt: now,
		updatedAt: now,
		stages: [],
		items: [],
		tools: [],
	};
	createSqliteStore(database).apply({ decide: () => ({ result: null, workflow }) });
}

/**
 * Copies the default harness the CLI ships into `<workspace>/harness/<version>`, where the
 * workspace can customize it. Never writes outside the workspace.
 */
export function ensureDefaultHarness(workspaceDir: string, version = "v0.2.0"): string {
	const dest = join(getHarnessDir(workspaceDir), version);
	if (isHarnessDir(dest)) return dest;

	const src = getDefaultHarnessSource(version);
	if (!isHarnessDir(src)) {
		throw new Error(`Default harness not found at ${src}`);
	}

	copyDir(src, dest);
	return dest;
}

export function initWorkspace(name: string): { workspaceDir: string; info: WorkspaceInfo } {
	ensureLetraDirs();

	const workspaceDir = getWorkspacePath(slugifyWorkspaceName(name));
	if (existsSync(workspaceDir)) {
		throw new Error(`Workspace "${name}" already exists at ${workspaceDir}`);
	}

	const workspaceId = `ws_${crypto.randomBytes(4).toString("hex")}`;
	const templateId = "flow-main";
	const harnessVersion = "v0.2.0";

	const info: WorkspaceInfo = {
		id: workspaceId,
		name,
		createdAt: new Date().toISOString(),
		templateId,
		template: templateId,
		harnessVersion,
		folders: [],
	};
	ensureExternalWorkspaceLayout(workspaceDir, {
		workspace: info as unknown as Record<string, unknown>,
	});
	ensureDefaultHarness(workspaceDir, harnessVersion);

	return { workspaceDir, info };
}

export function loadWorkspaceInfo(workspaceName: string): WorkspaceInfo | null {
	const p = join(getWorkspacePath(workspaceName), "workspace.json");
	if (!existsSync(p)) return null;
	return JSON.parse(readFileSync(p, "utf-8"));
}

export function listWorkspaces(): WorkspaceInfo[] {
	const dir = getWorkspacesDir();
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => loadWorkspaceInfo(e.name))
		.filter((w): w is WorkspaceInfo => w !== null);
}
