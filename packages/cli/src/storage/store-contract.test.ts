/**
 * ITEM-140 AC2/AC3: the store contract, run against every adapter. ITEM-141
 * adds its SQLite adapter here with one more `describeOperationalStoreContract`.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Workflow } from "../commands/flow-init.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";
import {
	auditEntry,
	describeOperationalStoreContract,
	runFor,
	workflowWith,
} from "./contract/store-contract.js";
import { createFileStore } from "./files/file-store.js";
import { setWorkspaceTransactionFailureInjectorForTests } from "./files/workspace-transaction.js";
import { createMemoryStore } from "./memory-store.js";
import { StorageError } from "./operational-store.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";

function workspaceRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-store-contract-"));
	useWorkspaceFixture(root);
	return root;
}

describeOperationalStoreContract("memory", () => {
	const store = createMemoryStore();
	return { store, reopen: () => store };
});

describeOperationalStoreContract("files", () => {
	const root = workspaceRoot();
	return {
		store: createFileStore(root),
		reopen: () => createFileStore(root),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
});

describeOperationalStoreContract("sqlite", () => {
	const root = mkdtempSync(join(tmpdir(), "letra-sqlite-contract-"));
	const path = join(root, "letra.db");
	return {
		store: createSqliteStore(path),
		reopen: () => createSqliteStore(path),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
});

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

describe("file adapter: atomic writes (ITEM-140 AC2)", () => {
	const roots: string[] = [];
	afterEach(() => {
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});
	const fresh = () => {
		const root = workspaceRoot();
		roots.push(root);
		return root;
	};

	it("keeps the layout the CLI always had, and leaves no temporary file behind", () => {
		const root = fresh();
		const store = createFileStore(root);
		store.apply({
			decide: () => ({
				result: null,
				workflow: workflowWith([{}]),
				runs: [runFor("ITEM-1")],
				audit: [auditEntry("log-1")],
				remember: { key: "op-1", record: { fingerprint: "f" } },
			}),
		});
		const dir = fixtureDir(root);
		expect(JSON.parse(readFileSync(join(dir, "workflow.json"), "utf8")).items).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(dir, "runtime", "runs.json"), "utf8"))).toMatchObject({
			schemaVersion: 1,
		});
		expect(
			JSON.parse(readFileSync(join(dir, "operations", "idempotency.json"), "utf8"))["op-1"],
		).toEqual({ fingerprint: "f" });
		expect(filesUnder(join(dir, "session-log")).some((file) => file.endsWith(".jsonl"))).toBe(
			true,
		);
		expect(filesUnder(dir).filter((file) => /\.tmp/.test(file))).toEqual([]);
		expect(existsSync(join(dir, "runtime", "workspace-transaction.json"))).toBe(false);
	});

	it("a change that fails before its commit marker leaves every file as it was", () => {
		const root = fresh();
		const store = createFileStore(root);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
		const before = readFileSync(join(fixtureDir(root), "workflow.json"), "utf8");
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point === "after-prepare") throw new Error("crash");
		});
		expect(() =>
			store.apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([{}, {}]),
					runs: [runFor("ITEM-1")],
					audit: [auditEntry("log-1")],
				}),
			}),
		).toThrow("crash");
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		expect(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).toBe(before);
		expect(createFileStore(root).read().runs).toEqual([]);
		expect(createFileStore(root).audit()).toEqual([]);
	});

	it("a change that fails after its commit marker is durable: the next reader sees all of it", () => {
		const root = fresh();
		const store = createFileStore(root);
		store.apply({ decide: () => ({ result: null, workflow: workflowWith([{}]) }) });
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point === "after-commit-marker") throw new Error("crash");
		});
		let failure: unknown;
		try {
			store.apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([{}, {}]),
					runs: [runFor("ITEM-1")],
					audit: [auditEntry("log-1")],
				}),
			});
		} catch (error) {
			failure = error;
		}
		setWorkspaceTransactionFailureInjectorForTests(undefined);
		expect(failure).toBeInstanceOf(StorageError);
		expect((failure as StorageError).code).toBe("COMMITTED");
		const reader = createFileStore(root).read();
		expect((reader.workflow as Workflow).items).toHaveLength(2);
		expect(reader.runs).toHaveLength(1);
		expect(
			createFileStore(root)
				.audit()
				.map((entry) => entry.id),
		).toEqual(["log-1"]);
	});
});
