import { spawnSync } from "node:child_process";
import { cpSync } from "node:fs";
import * as sqliteAdapter from "./sqlite/sqlite-store.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createSqliteStore } from "./sqlite/sqlite-store.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { resolveDirection } from "../agent-direction/service.js";
import { buildResume } from "../agent-direction/resume.js";
import { doctor } from "../commands/doctor.js";
import { workflowWith } from "./contract/store-contract.js";
import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { previewStateMigration, applyStateMigration } from "./state-migration.js";
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it("AC1: confere as seis entidades sem criar ou alterar arquivos", () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-migration-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-migration", name: "migration", folders: [] }),
	);
	const workflow = JSON.stringify({
		items: [
			{
				id: "ITEM-1",
				stage: "editing",
				spec: "article",
				reworkHistory: [{ reason: "revisar" }],
			},
		],
		stages: [],
		targets: [{ id: "target-1", path: "/tmp/article" }],
	});
	writeFileSync(join(root, "workflow.json"), workflow);
	mkdirSync(join(root, "reports/security"), { recursive: true });
	writeFileSync(join(root, "reports/security/ITEM-1.json"), '{"result":"ok"}');
	mkdirSync(join(root, "operations"), { recursive: true });
	writeFileSync(
		join(root, "operations/idempotency.json"),
		'{"retry":{"fingerprint":"original"}}',
	);
	mkdirSync(join(root, "runtime"), { recursive: true });
	writeFileSync(
		join(root, "runtime/runs.json"),
		'{"schemaVersion":1,"runs":[{"id":"run-original","itemId":"ITEM-1","gateDecisions":[{"id":"decision-original"}]}]}',
	);
	writeFileSync(
		join(root, "session-log.json"),
		JSON.stringify({
			entries: [
				{
					id: "log-original",
					timestamp: "2025-01-01T00:00:00Z",
					action: "manual",
					description: "Histórico original",
				},
			],
		}),
	);
	const before = readdirSync(root);
	const report = previewStateMigration(root);
	expect(Object.keys(report.entities)).toHaveLength(6);
	for (const entity of Object.values(report.entities))
		expect(entity.destination).toEqual(entity.source);
	expect(report.entities.items.source.count).toBe(1);
	expect(report.stateRevision.destination).toBe(report.stateRevision.source);
	expect(readdirSync(root)).toEqual(before);
	expect(readFileSync(join(root, "workflow.json"), "utf8")).toBe(workflow);
});
it("AC2: aplica em banco temporário e preserva o item e seu histórico", () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-apply-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-migration", name: "migration", folders: [] }),
	);
	writeFileSync(
		join(root, "workflow.json"),
		JSON.stringify({
			...workflowWith(),
			items: [
				{
					description: "Migrar artigo",
					createdAt: "2025-01-01T00:00:00Z",
					id: "ITEM-2",
					stage: "editing",
					spec: "article",
					ac: [{ id: "AC1", done: true }],
					reworkHistory: [{ reason: "revisar" }],
					handoff: { to: "editor" },
				},
			],
			stages: [],
		}),
	);
	const report = applyStateMigration(root, "agent:test");
	for (const entity of Object.values(report.entities))
		expect(entity.destination).toEqual(entity.source);
	expect(readFileSync(join(root, "letra.db")).length).toBeGreaterThan(0);
	expect(loadWorkflow(root)?.items[0]?.reworkHistory).toEqual([{ reason: "revisar" }]);
	expect(resolveDirection(root, { itemId: "ITEM-2" }).item?.id).toBe("ITEM-2");
	expect(() => buildResume(root)).not.toThrow();
	expect(() => doctor(root)).not.toThrow();
});
function emptyWorkspace() {
	const root = mkdtempSync(join(tmpdir(), "letra-state-refusal-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-migration", name: "migration", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	return root;
}
function tree(root: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => {
				const path = join(e.parentPath, e.name);
				return [
					path.slice(root.length),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				];
			}),
	);
}
it.each(["claim", "lease", "database", "version", "invalid-log"])(
	"AC3: recusa %s e preserva todos os bytes da origem",
	(scenario) => {
		const root = emptyWorkspace();
		if (scenario === "claim")
			writeFileSync(
				join(root, "workflow.json"),
				JSON.stringify(
					workflowWith([{ claimedBy: "editor", claimExpiresAt: "2999-01-01T00:00:00Z" }]),
				),
			);
		if (scenario === "lease") {
			mkdirSync(join(root, "runtime"));
			writeFileSync(
				join(root, "runtime/runs.json"),
				JSON.stringify({
					schemaVersion: 1,
					runs: [{ id: "run-live", lease: { expiresAt: "2999-01-01T00:00:00Z" } }],
				}),
			);
		}
		if (scenario === "database")
			createSqliteStore(join(root, "letra.db")).apply({
				decide: () => ({ result: null, workflow: workflowWith() }),
			});
		if (scenario === "version") {
			mkdirSync(join(root, "workflow-definitions/editorial/versions"), { recursive: true });
			writeFileSync(
				join(root, "workflow-definitions/editorial/versions/v1.json"),
				JSON.stringify({
					content: { name: "Editorial", stages: [] },
					contentHash: "alterado",
				}),
			);
		}
		if (scenario === "invalid-log")
			writeFileSync(
				join(root, "session-log.json"),
				'{"entries":[{"id":"original-sem-data"}]}',
			);
		const before = tree(root);
		expect(() => applyStateMigration(root, "agent:test")).toThrow();
		expect(tree(root)).toEqual(before);
	},
);
it("AC3: divergência na leitura de volta remove banco e backup temporários", () => {
	const root = emptyWorkspace();
	const before = tree(root);
	const original = sqliteAdapter.createSqliteStore;
	const spy = vi.spyOn(sqliteAdapter, "createSqliteStore").mockImplementation((path) => {
		const store = original(path);
		const read = store.read;
		store.read = () => {
			const snapshot = read();
			if (snapshot.workflow) snapshot.workflow.items = [];
			return snapshot;
		};
		return store;
	});
	try {
		expect(() => applyStateMigration(root, "agent:test")).toThrow("MIGRATION_MISMATCH");
	} finally {
		spy.mockRestore();
	}
	expect(tree(root)).toEqual(before);
});
it.each(["absent", "zero-bytes", "schema-only"])(
	"AC4: backup integral antes do banco e legado intacto (%s)",
	(database) => {
		const root = emptyWorkspace();
		mkdirSync(join(root, "specs/article"), { recursive: true });
		writeFileSync(join(root, "specs/article/spec.md"), "# Artigo original");
		if (database === "zero-bytes") writeFileSync(join(root, "letra.db"), "");
		if (database === "schema-only") createSqliteStore(join(root, "letra.db")).read();
		const before = tree(root);
		const original = sqliteAdapter.createSqliteStore;
		const spy = vi.spyOn(sqliteAdapter, "createSqliteStore").mockImplementation((path) => {
			if (path.includes("migration-") && path.endsWith(".db")) {
				const backup = readdirSync(root).find((name) =>
					name.startsWith("migration-backup-"),
				)!;
				expect(backup).toBeTruthy();
				const manifest = JSON.parse(
					readFileSync(join(root, backup, "manifest.sha256.json"), "utf8"),
				);
				for (const [key, hash] of Object.entries(manifest))
					expect(
						createHash("sha256")
							.update(readFileSync(join(root, backup, key)))
							.digest("hex"),
					).toBe(hash);
			}
			return original(path);
		});
		let result: ReturnType<typeof applyStateMigration>;
		try {
			result = applyStateMigration(root, "agent:test");
		} finally {
			spy.mockRestore();
		}
		const manifest = JSON.parse(
			readFileSync(join(root, result!.backup, "manifest.sha256.json"), "utf8"),
		);
		expect(Object.keys(manifest)).toHaveLength(Object.keys(before).length);
		expect(readFileSync(join(root, "legacy-0.15/workflow.json"))).toEqual(
			readFileSync(join(root, result!.backup, "workflow.json")),
		);
		expect(existsSync(join(root, "workflow.json"))).toBe(false);
		expect(readFileSync(join(root, "specs/article/spec.md"), "utf8")).toBe("# Artigo original");
		expect(readFileSync(join(root, "workspace.json"))).toEqual(
			readFileSync(join(root, result!.backup, "workspace.json")),
		);
	},
);
it.skipIf(!process.env.LETRA_LEGACY_CLI)(
	"AC4: CLI publicada 0.15 não grava no workspace migrado",
	() => {
		const root = emptyWorkspace();
		applyStateMigration(root, "agent:test");
		const home = mkdtempSync(join(tmpdir(), "letra-legacy-home-"));
		roots.push(home);
		const data = join(home, ".letra/workspaces/migration");
		mkdirSync(data, { recursive: true });
		cpSync(root, data, { recursive: true });
		const before = tree(data);
		const result = spawnSync(
			process.execPath,
			[process.env.LETRA_LEGACY_CLI!, "flow", "move", "ITEM-1", "--to", "review"],
			{
				cwd: home,
				encoding: "utf8",
				env: {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					LETRA_WORKSPACE: "migration",
					AI_AGENT: "migration-test",
					LETRA_CEILING_DIRECTORIES: home,
				},
			},
		);
		expect(result.status, result.stdout + result.stderr).not.toBe(0);
		expect(tree(data)).toEqual(before);
		expect(existsSync(join(data, "workflow.json"))).toBe(false);
	},
);
it("AC5: simulação e aplicação repetidas não gravam e há uma auditoria completa", () => {
	const root = emptyWorkspace();
	const first = applyStateMigration(root, "agent:migration-test");
	const entries = createSqliteStore(join(root, "letra.db"))
		.audit()
		.filter((e) => e.action === "workspace_state_migrated");
	expect(entries).toHaveLength(1);
	expect(entries[0].details).toMatchObject({
		actor: "agent:migration-test",
		report: first.entities ? expect.any(Object) : null,
		backup: first.backup,
	});
	const before = tree(root);
	expect(applyStateMigration(root, "agent:migration-test").alreadyMigrated).toBe(true);
	expect(previewStateMigration(root)).toMatchObject({
		entities: first.entities,
		alreadyMigrated: true,
	});
	expect(tree(root)).toEqual(before);
});
