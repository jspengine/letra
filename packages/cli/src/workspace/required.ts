import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { listWorkspaceEntries } from "./entry.js";
import { requireWorkspaceResolution, type WorkspaceResolution } from "./resolver.js";

export const WORKSPACE_REQUIRED = "WORKSPACE_REQUIRED";

/** Files and folders the CLI used to read a workspace from. They only warn now; they never resolve. */
const OLD_MARKERS = [".letra-link", "letra.manifest.json", "workflow.json", ".letra"] as const;

function normalize(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

/** First old-format marker in `cwd` or one of its parents, or null. The home's own ~/.letra is not one. */
export function findOldFormat(cwd: string): string | null {
	const home = normalize(resolve(homedir()));
	let dir = resolve(cwd);
	for (;;) {
		for (const marker of OLD_MARKERS) {
			const path = join(dir, marker);
			if (marker === ".letra" && normalize(dir) === home) continue;
			if (!existsSync(path)) continue;
			if (marker === ".letra" && !statSync(path).isDirectory()) continue;
			return path;
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** No workspace resolves for the folder. Thrown by `requireWorkspace`; never created implicitly. */
export class WorkspaceRequiredError extends Error {
	readonly code = WORKSPACE_REQUIRED;
	readonly folder: string;
	readonly options: Array<{ id: string; name: string }>;
	readonly oldFormatPath: string | null;

	constructor(folder: string) {
		const options = listWorkspaceEntries().workspaces.map((w) => ({ id: w.id, name: w.name }));
		const oldFormatPath = findOldFormat(folder);
		const lines = [`${WORKSPACE_REQUIRED}: nenhum workspace para ${folder}.`];
		if (options.length > 0) {
			lines.push("Workspaces existentes:", ...options.map((o) => `  - ${o.name} (${o.id})`));
		}
		if (oldFormatPath) lines.push(`formato antigo em ${oldFormatPath}, rode letra init`);
		lines.push(
			"Próximo passo: letra init (cria um workspace e registra esta pasta) ou letra <comando> --workspace <nome>",
		);
		super(lines.join("\n"));
		this.name = "WorkspaceRequiredError";
		this.folder = folder;
		this.options = options;
		this.oldFormatPath = oldFormatPath;
	}
}

/** The workspace for `cwd`, or WorkspaceRequiredError. Reads only; writes nothing. */
export function requireWorkspace(cwd: string = process.cwd()): WorkspaceResolution {
	return requireWorkspaceResolution(cwd);
}
