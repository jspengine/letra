/**
 * ITEM-141 AC3: one process of the claim race in `claim-race.test.ts`.
 *
 * argv: <project folder> <actor> <executor> <go file>. The home comes from the
 * environment (the test's isolated home). It reads the direction first, waits for
 * the go file so every process claims at the same moment on the same revision, and
 * prints one JSON line with what the claim answered.
 */
import { existsSync } from "node:fs";
import { claimOperation, directionForOperation } from "./service.js";

const [project, actor, executorId, goFile] = process.argv.slice(2) as [
	string,
	string,
	string,
	string,
];
process.chdir(project);

const expectedRevision = directionForOperation(project, { itemId: "ITEM-1" }).revision;
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(goFile)) Atomics.wait(wait, 0, 0, 2);

const result = await claimOperation(project, {
	itemId: "ITEM-1",
	actor,
	executorId,
	capability: "write_spec",
	reason: "claim race",
	expectedRevision,
});
console.log(JSON.stringify({ actor, outcome: result.outcome, reasonCode: result.reasonCode }));
