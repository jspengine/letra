/**
 * ITEM-140: the one composition point of the operational store.
 *
 * Every caller gets its store from `operationalStore(root)`. Production uses
 * the file adapter; a test (or, in 130.6, the SQLite adapter) installs another
 * factory with `useOperationalStore`. No other module picks an adapter.
 */
import { resolve } from "node:path";
import { resolveDataDir } from "../workspace/resolver.js";
import { createFileStore } from "./files/file-store.js";
import type { OperationalStore } from "./operational-store.js";

export type OperationalStoreFactory = (workspaceRoot: string) => OperationalStore;

export const fileStoreFactory: OperationalStoreFactory = createFileStore;

let factory: OperationalStoreFactory = fileStoreFactory;
/** Stores of a non-default factory, one per workspace data dir (an in-memory store must outlive a call). */
let cache = new Map<string, OperationalStore>();

/** The operational store of the workspace at `workspaceRoot`. */
export function operationalStore(workspaceRoot: string): OperationalStore {
	const root = resolve(workspaceRoot);
	if (factory === fileStoreFactory) return createFileStore(root);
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
