/**
 * ITEM-140: the one composition point of the operational store.
 *
 * Every caller gets its store from `operationalStore(root)`. Production uses
 * SQLite when the workspace has a `letra.db` and files otherwise (ITEM-141); a
 * test installs another factory with `useOperationalStore`. No other module picks an adapter.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getLetraDir, resolveDataDir } from "../workspace/resolver.js";
import { createFileStore } from "./files/file-store.js";
import type { OperationalStore } from "./operational-store.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";

export type OperationalStoreFactory = (workspaceRoot: string) => OperationalStore;

export const fileStoreFactory: OperationalStoreFactory = createFileStore;

/** ITEM-141: `letra.db` inside the workspace data dir. */
export function databasePath(workspaceRoot: string): string {
	return join(getLetraDir(workspaceRoot), "letra.db");
}

export const sqliteStoreFactory: OperationalStoreFactory = (workspaceRoot) =>
	createSqliteStore(databasePath(workspaceRoot));

/**
 * The default: a workspace that has a `letra.db` keeps its state there, any other
 * keeps the files it always had. There is no migration (ADR of the epic 130): a
 * workspace is born with one or the other.
 */
export const defaultStoreFactory: OperationalStoreFactory = (workspaceRoot) =>
	existsSync(databasePath(workspaceRoot))
		? sqliteStoreFactory(workspaceRoot)
		: fileStoreFactory(workspaceRoot);

let factory: OperationalStoreFactory = defaultStoreFactory;
/** Stores of a non-default factory, one per workspace data dir (an in-memory store must outlive a call). */
let cache = new Map<string, OperationalStore>();

/** The operational store of the workspace at `workspaceRoot`. */
export function operationalStore(workspaceRoot: string): OperationalStore {
	const root = resolve(workspaceRoot);
	if (factory === defaultStoreFactory) return defaultStoreFactory(root);
	const key = resolve(resolveDataDir(root) ?? root);
	let store = cache.get(key);
	if (!store) {
		store = factory(root);
		cache.set(key, store);
	}
	return store;
}

/**
 * Installs the adapter every later `operationalStore` call returns, and gives
 * back a function that restores the previous one. Stores created by the
 * replaced factory are dropped.
 */
export function useOperationalStore(next: OperationalStoreFactory): () => void {
	const previous = { factory, cache };
	factory = next;
	cache = new Map();
	return () => {
		factory = previous.factory;
		cache = previous.cache;
	};
}

export type {
	AuditEntry,
	Decision,
	IdempotencyRecord,
	OperationalState,
	OperationalStore,
	StateChange,
	StateRevision,
	StateSnapshot,
	StorageErrorCode,
} from "./operational-store.js";
export { StorageError, stateRevision } from "./operational-store.js";
export { createMemoryStore } from "./memory-store.js";
