import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the default harness ships from, relative to this compiled module. It is read-only:
 * nothing is ever written to it, and nothing is copied to the home. At runtime this resolves
 * to `dist/harness/default/{version}`; during tests (vitest) to `src/harness/default/{version}`.
 */
export function getDefaultHarnessSource(version: string): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		// bundled CLI: dist/index.js → dist/harness/default/{version}
		join(moduleDir, "harness", "default", version),
		// sources (vitest): src/workspace/resolution.ts → src/harness/default/{version}
		join(moduleDir, "..", "harness", "default", version),
	];
	return candidates.find((candidate) => isHarnessDir(candidate)) ?? candidates[0];
}

/** A harness directory is usable only when it ships at least one flow. */
export function isHarnessDir(path: string): boolean {
	return existsSync(join(path, "flows"));
}
