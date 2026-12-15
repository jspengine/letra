import { join } from "node:path";
import { createSqliteStore } from "../storage/sqlite/sqlite-store.js";

/**
 * Test helper (ITEM-141): the workflow a workspace keeps in its `letra.db`, read the way
 * the CLI would, for tests that run `init` and check what it stored.
 */
// biome-ignore lint/suspicious/noExplicitAny: the tests index into the workflow freely
export function storedWorkflow(dataDir: string): any {
	return createSqliteStore(join(dataDir, "letra.db")).read().workflow;
}
