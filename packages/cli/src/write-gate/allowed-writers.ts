/**
 * ITEM-139 AC1: the modules allowed to call the writing functions of `node:fs`.
 *
 * Everything else writes through the write gate (`write-gate/index.ts`), which only
 * writes inside the workspace and its registered folders. `architecture/write-gate.test.ts`
 * fails when a module outside this list writes with `node:fs`, and when a module in the
 * list no longer does.
 *
 * Paths are relative to `packages/cli/src`, with `/`.
 */
const GATE: Record<string, string> = {
	"write-gate/index.ts": "the write gate itself",
};

/**
 * The modules that write the operational state today (workflow, runs, operations,
 * audit, session log, backups, versions, health, locks). They stay out of the gate on
 * purpose: ITEM-140 (130.5) replaces them with the storage layer, which is the other
 * exception the spec allows. When the storage layer lands, it takes their place here.
 */
const OPERATIONAL_STATE: Record<string, string> = {
	"domain-operations/service.ts":
		"operation records and audit of the domain operations (state, ITEM-140)",
	"domain-operations/passage-transaction.ts":
		"passage transaction journal and lock (state, ITEM-140)",
	"domain-operations/workspace-transaction.ts":
		"workspace transaction journal, lock and audit append (state, ITEM-140)",
	"execution-runs/store.ts": "runs store with its lock (state, ITEM-140)",
	"session-log.ts": "session log (state, ITEM-140)",
	"workflow-backups.ts": "workflow backups (state, ITEM-140)",
	"workflow-versions/service.ts":
		"workflow definitions, drafts and published versions (state, ITEM-140)",
	"health-record.ts": "health record (state, ITEM-140)",
	"commands/flow-init.ts":
		"writeWorkflow/saveWorkflow, the writer of workflow.json (state, ITEM-140)",
	"commands/flow-workflow.ts":
		"rewrites workflow.json from `letra flow workflow` (state, ITEM-140)",
	"orchestrator/orchestrator.ts": "the orchestrator's item locks (state, ITEM-140)",
};

/** Test and benchmark support: writes only to temporary folders the test creates. Not shipped behaviour. */
const TEST_SUPPORT: Record<string, string> = {
	"test/adversary-workspace.ts": "test fixture in a temporary folder",
	"test/isolate-home.ts": "test setup: a temporary home",
	"test/queue-workspace.ts": "test fixture in a temporary folder",
	"test/renamed-workspace.ts": "test fixture in a temporary folder",
	"test/workspace-fixture.ts": "test fixture: a workspace in the isolated home",
	"security/legacy-snapshot-fixture.ts": "test fixture in a temporary folder",
	"usage/transcript-fixture.ts": "test fixture in a temporary folder",
	"bench/cli.ts": "benchmark report and temporary fixtures (bench:context, dev only)",
	"bench/context-cost.ts": "benchmark temporary fixtures (bench:context, dev only)",
	"bench/fixture.ts": "benchmark temporary fixtures (bench:context, dev only)",
	"bench/run.ts": "benchmark temporary folder (bench:context, dev only)",
};

/**
 * Callers that still write with `node:fs` and move to the gate in the next PR of the
 * stack (adapters, init, sync, hooks, board, operations' spec edits). Empty at the end
 * of ITEM-139.
 */
const PENDING_MIGRATION: Record<string, string> = {
	"adapters/claude-session-hooks.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"adapters/claude-settings.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"adapters/generate.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"adapters/regenerate.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"agents/service.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/ac.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/decision.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/flow-visualize.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/init.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/push.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/spec.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"commands/sync.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"diagnostics/detectors/harness-stale.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"diagnostics/detectors/missing-dir.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"diagnostics/engine.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"diagnostics/snapshot.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"flow-serve/routes/workflow-routes.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"flow-serve/specs.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"identity/service.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"identity/signing.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"phases/runner.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"spec-catalog/service.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"spec-frontmatter/migrate.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"workspace/folders.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
	"workspace/index.ts": "pending: moves to the write gate (ITEM-139 PR 2)",
};

export const ALLOWED_FS_WRITERS: Readonly<Record<string, string>> = {
	...GATE,
	...OPERATIONAL_STATE,
	...TEST_SUPPORT,
	...PENDING_MIGRATION,
};

/** The `node:fs` functions that create, change, move or remove something on disk. */
const WRITE_FUNCTIONS = new Set(
	[
		"writeFile",
		"appendFile",
		"rm",
		"rmdir",
		"rename",
		"copyFile",
		"cp",
		"mkdir",
		"mkdtemp",
		"unlink",
		"truncate",
		"symlink",
		"link",
		"open",
		"write",
		"writev",
		"chmod",
	]
		.flatMap((name) => [name, `${name}Sync`])
		.concat(["createWriteStream"]),
);

const FS_MODULE = String.raw`["'](?:node:)?fs(?:/promises)?["']`;
const NAMED_IMPORT = new RegExp(
	String.raw`import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*${FS_MODULE}`,
	"g",
);
const NAMESPACE_IMPORT = new RegExp(
	String.raw`import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*${FS_MODULE}`,
	"g",
);
const NAMESPACE_DYNAMIC = new RegExp(
	String.raw`(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+import|require)\(\s*${FS_MODULE}\s*\)`,
	"g",
);
const DESTRUCTURED_DYNAMIC = new RegExp(
	String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+import|require)\(\s*${FS_MODULE}\s*\)`,
	"g",
);

/** The names a `{ a, b as c }` list brings in, as they are exported (`b`, not `c`). */
function importedNames(list: string): Array<{ name: string; local: string }> {
	return list
		.split(",")
		.map((part) => part.trim().replace(/^type\s+/, ""))
		.filter(Boolean)
		.map((part) => {
			const [name, local] = part.split(/\s+as\s+|\s*:\s*/).map((piece) => piece.trim());
			return { name: name as string, local: (local ?? name) as string };
		});
}

/** The writing functions of `node:fs` a source file uses, in order of appearance. */
export function fsWritesIn(source: string): string[] {
	const found: string[] = [];
	const namespaces = new Set<string>();
	const add = (name: string) => {
		if (WRITE_FUNCTIONS.has(name) && !found.includes(name)) found.push(name);
	};
	for (const pattern of [NAMED_IMPORT, DESTRUCTURED_DYNAMIC]) {
		for (const match of source.matchAll(pattern)) {
			for (const { name, local } of importedNames(match[1] ?? "")) {
				if (name === "promises") namespaces.add(local);
				else add(name);
			}
		}
	}
	for (const pattern of [NAMESPACE_IMPORT, NAMESPACE_DYNAMIC]) {
		for (const match of source.matchAll(pattern)) namespaces.add(match[1] as string);
	}
	for (const namespace of namespaces) {
		for (const match of source.matchAll(
			new RegExp(String.raw`\b${namespace}\.(?:promises\.)?(\w+)\b`, "g"),
		)) {
			add(match[1] as string);
		}
	}
	return found;
}
