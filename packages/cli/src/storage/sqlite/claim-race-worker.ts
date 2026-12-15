/**
 * ITEM-141 AC3: the process of the two-process claim race (see sqlite-store.test.ts).
 *
 * argv: <letra.db> <actor> <go-file> <mode: "decide" | "revision" | "operation"> [workspace root]
 * It opens its own connection, waits until the go file exists (so every process
 * starts its claim at the same moment), claims ITEM-1 and prints one JSON line.
 */
import { existsSync } from "node:fs";
import type { Item, Workflow } from "../../commands/flow-init.js";
import { StorageError } from "../operational-store.js";
import { createSqliteStore } from "./sqlite-store.js";

const [databasePath, actor, goFile, mode] = process.argv.slice(2) as [
	string,
	string,
	string,
	string,
];

const store = createSqliteStore(databasePath);
// Read the state before the others write: this is what makes the race real.
const seen = store.read().revision;

const wait = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(goFile)) Atomics.wait(wait, 0, 0, 2);

try {
	store.apply({
		expectedRevision: mode === "revision" ? seen : undefined,
		decide: (current) => {
			const workflow = current.workflow as Workflow;
			const item = workflow.items[0] as Item;
			if (item.claimedBy) throw new Error(`ALREADY_CLAIMED:${item.claimedBy}`);
			item.claimedBy = actor;
			item.claimExpiresAt = "2099-01-01T00:00:00.000Z";
			return { result: actor, workflow };
		},
	});
	console.log(JSON.stringify({ actor, outcome: "claimed" }));
} catch (error) {
	console.log(
		JSON.stringify({
			actor,
			outcome: "refused",
			code: error instanceof StorageError ? error.code : "ERROR",
			message: error instanceof Error ? error.message : String(error),
		}),
	);
}
