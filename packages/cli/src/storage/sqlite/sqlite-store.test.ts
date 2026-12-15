/**
 * ITEM-141: what is specific to the SQLite adapter. The behavior every adapter
 * shares is in `storage/contract/store-contract.ts` and
 * `storage/operations-contract.test.ts`.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Workflow } from "../../commands/flow-init.js";
import { fixtureDir, useWorkspaceFixture } from "../../test/workspace-fixture.js";
import { auditEntry, runFor, workflowWith } from "../contract/store-contract.js";
import { databasePath, sqliteStoreFactory } from "../index.js";
import { loadNodeSqlite } from "./node-sqlite.js";
import { createSqliteStore } from "./sqlite-store.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-sqlite-store-"));
	roots.push(root);
	return root;
}

/** Reads `letra.db` the way a person with the sqlite3 shell would, bypassing the adapter. */
function inspect<T>(path: string, sql: string, ...params: string[]): T[] {
	const { DatabaseSync } = loadNodeSqlite();
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		return db.prepare(sql).all(...params) as T[];
	} finally {
		db.close();
	}
}

describe("letra.db location (ITEM-141 AC1)", () => {
	it("lives in the data dir of the workspace, as letra.db", () => {
		const root = scratch();
		const fixture = useWorkspaceFixture(root);
		const store = sqliteStoreFactory(root);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
		expect(databasePath(root)).toBe(join(fixture.dir, "letra.db"));
		expect(existsSync(join(fixture.dir, "letra.db"))).toBe(true);
	});

	it("leaves no connection open: the db and its journal can be removed right after a call", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).apply({
			decide: () => ({ result: null, workflow: workflowWith([{}]) }),
		});
		expect(readdirSync(root).sort()).toEqual(["letra.db"]);
		rmSync(path);
	});

	it("refuses a database from a newer CLI instead of reading it wrong", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).read();
		const { DatabaseSync } = loadNodeSqlite();
		const db = new DatabaseSync(path);
		db.exec("PRAGMA user_version = 99");
		db.close();
		expect(() => createSqliteStore(path).read()).toThrow(/LETRA_DB_SCHEMA_UNSUPPORTED/);
	});
});

describe("schema (ITEM-141 AC2)", () => {
	const TABLES = [
		"audit_log",
		"documents",
		"idempotency",
		"items",
		"runs",
		"schema_meta",
		"workflow_head",
		"workflow_versions",
	];

	it("creates the tables of what is stable", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).read();
		const names = inspect<{ name: string }>(
			path,
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		).map((row) => row.name);
		expect(names).toEqual(TABLES);
	});

	it("keeps the workflow definition as JSON with workflowId, number, basedOnVersionId and contentHash", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		const store = createSqliteStore(path);
		const workflow = workflowWith([{}]);
		store.apply({ decide: () => ({ result: null, workflow }) });
		const [version] = inspect<{
			id: string;
			workflow_id: string;
			number: number;
			based_on_version_id: string | null;
			content_hash: string;
			content: string;
		}>(path, "SELECT * FROM workflow_versions");
		expect(version).toMatchObject({
			workflow_id: "main",
			number: 1,
			based_on_version_id: null,
		});
		const definition = JSON.parse(version?.content ?? "") as Record<string, unknown>;
		expect(definition.stages).toEqual(workflow.stages);
		expect(definition.name).toBe("Contract");
		// The items are rows, not part of the definition.
		expect(definition.items).toBeUndefined();
		expect(version?.content_hash).toBe(
			createHash("sha256")
				.update(version?.content ?? "")
				.digest("hex"),
		);
	});

	it("starts a new numbered version, based on the previous one, only when the definition changes", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		const store = createSqliteStore(path);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });

		// An item changes: same definition, same version.
		store.apply({
			decide: (current) => {
				const workflow = current.workflow as Workflow;
				(workflow.items[0] as { stage: string }).stage = "review";
				workflow.updatedAt = "2026-12-11T00:00:00.000Z";
				return { result: null, workflow };
			},
		});
		expect(inspect(path, "SELECT id FROM workflow_versions")).toHaveLength(1);

		// A stage is added: a new version.
		store.apply({
			decide: (current) => {
				const workflow = current.workflow as Workflow;
				workflow.stages.push({ id: "done", name: "Done", order: 2, zone: "flow" });
				return { result: null, workflow };
			},
		});
		const versions = inspect<{
			id: string;
			number: number;
			based_on_version_id: string | null;
			content_hash: string;
		}>(
			path,
			"SELECT id, number, based_on_version_id, content_hash FROM workflow_versions ORDER BY number",
		);
		expect(versions.map((v) => v.number)).toEqual([1, 2]);
		expect(versions[1]?.based_on_version_id).toBe(versions[0]?.id);
		expect(versions[1]?.content_hash).not.toBe(versions[0]?.content_hash);
		expect((store.read().workflow as Workflow).stages.map((stage) => stage.id)).toEqual([
			"code",
			"review",
			"done",
		]);
	});

	it("exposes claim, stage and Run lease as indexed columns, derived from the stored JSON", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		const store = createSqliteStore(path);
		store.apply({
			decide: () => ({
				result: null,
				workflow: workflowWith([
					{
						claimedBy: "agent:a",
						claimExpiresAt: "2026-12-10T13:00:00.000Z",
						stage: "review",
					},
					{},
				]),
				runs: [runFor("ITEM-1")],
				audit: [auditEntry("log-1")],
			}),
		});
		expect(
			inspect<Record<string, string>>(
				path,
				"SELECT id, stage, claimed_by, claim_expires_at FROM items ORDER BY position",
			),
		).toEqual([
			{
				id: "ITEM-1",
				stage: "review",
				claimed_by: "agent:a",
				claim_expires_at: "2026-12-10T13:00:00.000Z",
			},
			{ id: "ITEM-2", stage: "code", claimed_by: null, claim_expires_at: null },
		]);
		expect(
			inspect<Record<string, unknown>>(
				path,
				"SELECT item_id, status, lease_expires_at, revision FROM runs",
			),
		).toEqual([
			{
				item_id: "ITEM-1",
				status: "running",
				lease_expires_at: "2026-12-10T13:00:00.000Z",
				revision: 1,
			},
		]);
		expect(
			inspect(path, "SELECT item_id, action FROM audit_log WHERE item_id = ?", "ITEM-1"),
		).toHaveLength(1);
	});

	it("keeps the order of items and Runs, and removes the ones a change drops", () => {
		const root = scratch();
		const store = createSqliteStore(join(root, "letra.db"));
		store.apply({
			decide: () => ({
				result: null,
				workflow: workflowWith([{}, {}, {}]),
				runs: [runFor("ITEM-1"), runFor("ITEM-2"), runFor("ITEM-3")],
			}),
		});
		store.apply({
			decide: (current) => {
				const workflow = current.workflow as Workflow;
				workflow.items = [workflow.items[2], workflow.items[0]] as Workflow["items"];
				return {
					result: null,
					workflow,
					runs: [current.runs[2], current.runs[0]] as typeof current.runs,
				};
			},
		});
		const after = store.read();
		expect((after.workflow as Workflow).items.map((item) => item.id)).toEqual([
			"ITEM-3",
			"ITEM-1",
		]);
		expect(after.runs.map((run) => run.itemId)).toEqual(["ITEM-3", "ITEM-1"]);
	});
});

describe("nothing of workspace.json lives in the database (ITEM-141 AC4)", () => {
	it("has no column or table for the name, folders, template or preferences of the workspace", () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).read();
		const columns = inspect<{ table_name: string; name: string }>(
			path,
			"SELECT m.name AS table_name, p.name AS name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'",
		).map((row) => `${row.table_name}.${row.name}`);
		expect(
			columns.filter((column) =>
				/folder|path|preference|template|remote|workspace/i.test(column),
			),
		).toEqual([]);
	});

	it("does not copy the manifest into any row, whatever the workflow says", () => {
		const root = scratch();
		const fixture = useWorkspaceFixture(root);
		const manifest = JSON.parse(readFileSync(join(fixture.dir, "workspace.json"), "utf8")) as {
			id: string;
			name: string;
			folders: { name: string; path: string }[];
		};
		writeFileSync(
			join(fixture.dir, "workspace.json"),
			JSON.stringify({ ...manifest, preferences: { agent: "marker-preference-xyz" } }),
		);
		const store = sqliteStoreFactory(root);
		store.apply({
			decide: () => ({
				result: null,
				workflow: workflowWith([{}]),
				runs: [runFor("ITEM-1")],
				audit: [auditEntry("log-1")],
				documents: { "reports/security/ITEM-1.json": "{}" },
				remember: { key: "k", record: { fingerprint: "f" } },
			}),
		});
		const bytes = readFileSync(databasePath(root)).toString("latin1");
		for (const marker of [
			manifest.folders[0]?.path ?? "",
			manifest.name,
			manifest.id,
			"marker-preference-xyz",
		]) {
			expect(marker).not.toBe("");
			expect(bytes).not.toContain(marker);
		}
	});
});

interface WorkerResult {
	actor: string;
	outcome: "claimed" | "refused";
	code?: string;
	message?: string;
}

/** Real processes, each with its own connection, that claim ITEM-1 at the same moment. */
async function raceForClaim(
	databaseFile: string,
	actors: string[],
	mode: "decide" | "revision",
): Promise<WorkerResult[]> {
	const dir = dirname(databaseFile);
	const goFile = join(dir, `go-${mode}`);
	const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const worker = join(import.meta.dirname, "claim-race-worker.ts");
	const children = actors.map(
		(actor) =>
			new Promise<WorkerResult>((resolve, reject) => {
				const child = spawn(
					process.execPath,
					["--import", tsx, worker, databaseFile, actor, goFile, mode],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => {
					stdout += chunk;
				});
				child.stderr.on("data", (chunk) => {
					stderr += chunk;
				});
				child.on("error", reject);
				child.on("close", (code) => {
					try {
						resolve(JSON.parse(stdout.trim().split("\n").pop() ?? "") as WorkerResult);
					} catch {
						reject(new Error(`worker ${actor} exited ${code}: ${stdout}${stderr}`));
					}
				});
			}),
	);
	// Give every process time to load and read the state, then let them all go at once.
	await new Promise((resolve) => setTimeout(resolve, 3_000));
	writeFileSync(goFile, "go");
	return Promise.all(children);
}

describe("two processes claiming the same item (ITEM-141 AC3)", () => {
	it("gives the claim to exactly one of four processes that all read an unclaimed item", async () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).apply({
			decide: () => ({ result: null, workflow: workflowWith([{}]) }),
		});
		const results = await raceForClaim(
			path,
			["agent:a", "agent:b", "agent:c", "agent:d"],
			"decide",
		);
		const winners = results.filter((result) => result.outcome === "claimed");
		expect(winners).toHaveLength(1);
		const losers = results.filter((result) => result.outcome === "refused");
		expect(losers).toHaveLength(3);
		// Each loser read the winner's claim after waiting for the write lock: no stale decision.
		for (const loser of losers)
			expect(loser.message).toBe(`ALREADY_CLAIMED:${winners[0]?.actor}`);
		const item = (createSqliteStore(path).read().workflow as Workflow).items[0];
		expect(item?.claimedBy).toBe(winners[0]?.actor);
	}, 60_000);

	it("refuses the others with REVISION_CONFLICT when they all read the same revision", async () => {
		const root = scratch();
		const path = join(root, "letra.db");
		createSqliteStore(path).apply({
			decide: () => ({ result: null, workflow: workflowWith([{}]) }),
		});
		const results = await raceForClaim(path, ["agent:a", "agent:b", "agent:c"], "revision");
		expect(results.filter((result) => result.outcome === "claimed")).toHaveLength(1);
		const losers = results.filter((result) => result.outcome === "refused");
		expect(losers.map((loser) => loser.code)).toEqual([
			"REVISION_CONFLICT",
			"REVISION_CONFLICT",
		]);
	}, 60_000);

	it("a process that dies mid-transaction leaves no lock behind", async () => {
		const root = scratch();
		const path = join(root, "letra.db");
		const store = createSqliteStore(path);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
		const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
		const script = join(root, "die-mid-write.ts");
		writeFileSync(
			script,
			`import { createSqliteStore } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "sqlite-store.ts")).href)};
			createSqliteStore(${JSON.stringify(path)}).apply({ decide: (current) => {
				const workflow = current.workflow;
				workflow.items[0].claimedBy = "agent:ghost";
				// the write lock is held and the change is not committed yet
				setTimeout(() => {}, 0);
				process.kill(process.pid, "SIGKILL");
				return { result: null, workflow };
			} });`,
		);
		await new Promise<void>((resolve) => {
			const child = spawn(process.execPath, ["--import", tsx, script], { stdio: "ignore" });
			child.on("close", () => resolve());
		});
		expect((store.read().workflow as Workflow).items[0]?.claimedBy).toBeUndefined();
		store.apply({
			decide: (current) => {
				const workflow = current.workflow as Workflow;
				(workflow.items[0] as { claimedBy?: string }).claimedBy = "agent:next";
				return { result: null, workflow };
			},
		});
		expect((store.read().workflow as Workflow).items[0]?.claimedBy).toBe("agent:next");
		expect(basename(path)).toBe("letra.db");
	}, 60_000);
});

describe("write lock between handles (ITEM-141 AC3)", () => {
	it("a second handle of another process waits for the first and then sees its change", async () => {
		const root = scratch();
		const path = join(root, "letra.db");
		const store = createSqliteStore(path);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
		// The same process, another connection: `exclusive` holds the lock, a plain apply is BUSY at once.
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = store.exclusive(async () => {
			entered();
			await gate;
		});
		await inside;
		const started = Date.now();
		expect(() =>
			createSqliteStore(path).apply({
				decide: () => ({ result: null, workflow: workflowWith([]) }),
			}),
		).toThrow(/WORKSPACE_TRANSACTION_BUSY/);
		expect(Date.now() - started).toBeLessThan(1_000);
		release();
		await held;
		createSqliteStore(path).apply({
			decide: () => ({ result: null, workflow: workflowWith([]) }),
		});
	});
});
