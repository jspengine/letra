import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ITEM-138 AC1/AC5: production code no longer knows the old ways of finding a workspace.
 * Only `workspace/required.ts` may spell the old marker names: it uses them to warn that
 * a folder is in the old format, never to resolve anything.
 */
const WARNING_ONLY = new Set(["workspace/required.ts"]);

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
}

const production = sourceFiles(SRC).map((path) => ({
	path: relative(SRC, path).split(sep).join("/"),
	text: readFileSync(path, "utf8"),
}));

const FORBIDDEN: Array<{ what: string; pattern: RegExp; scope?: "outside-warning" }> = [
	{ what: ".letra-link", pattern: /\.letra-link/, scope: "outside-warning" },
	{ what: "LINK_FILE", pattern: /\bLINK_FILE\b/ },
	{ what: "detectManifest", pattern: /\bdetectManifest\b/ },
	{ what: "generateManifest", pattern: /\bgenerateManifest\b/ },
	{
		what: 'the resolution type "local"',
		pattern: /type\s*(?:===|!==|==|!=)\s*"local"|\btype:\s*"local"/,
	},
	{
		what: 'the resolution type "linked"',
		pattern: /type\s*(?:===|!==)\s*"linked"|\btype:\s*"linked"/,
	},
	{
		what: 'the resolution type "direct"',
		pattern: /type\s*(?:===|!==)\s*"direct"|\btype:\s*"direct"/,
	},
	// 130.3: the harness lives in the workspace; the home keeps only workspaces/.
	{ what: "shared-harness", pattern: /shared-harness/ },
	{
		what: "~/.letra/harness",
		pattern:
			/~\/\.letra\/harness|getLegacyHarnessPath|ensureSharedHarness|resolveHarnessRootGlobal/,
	},
];

describe("sem caminhos antigos (ITEM-138)", () => {
	for (const { what, pattern, scope } of FORBIDDEN) {
		it(`no production file uses ${what}`, () => {
			const hits = production
				.filter((file) => !(scope === "outside-warning" && WARNING_ONLY.has(file.path)))
				.filter((file) => pattern.test(file.text))
				.map((file) => file.path);
			expect(hits).toEqual([]);
		});
	}
});
