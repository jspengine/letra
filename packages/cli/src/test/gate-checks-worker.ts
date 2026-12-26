/**
 * ITEM-172 AC9: one process that runs an item's gate commands and dies at a chosen
 * moment, for `gate-checks/processes.test.ts`.
 *
 * argv: <project folder> <item> <actor> <executor> <moment>. The moment is the
 * number of the progress line at which to die, `before-write` or `after-write`.
 * The home comes from the environment (the test's isolated home).
 */
import { directionForOperation, runGateChecksOperation } from "../domain-operations/service.js";
import { sqliteStoreFactory, useOperationalStore } from "../storage/index.js";

const [project, itemId, actor, executorId, moment] = process.argv.slice(2) as [
	string,
	string,
	string,
	string,
	string,
];
process.chdir(project);
/** The way a crash ends a process: no handler, no `finally`. */
const die = () => {
	process.kill(process.pid, "SIGKILL");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
};

const expectedRevision = directionForOperation(project, { itemId }).revision;
if (moment.endsWith("-write"))
	useOperationalStore((root) => {
		const store = sqliteStoreFactory(root);
		return {
			...store,
			apply(change) {
				if (!String(change.decide).includes("gateChecks")) return store.apply(change);
				if (moment === "before-write") die();
				const applied = store.apply(change);
				die();
				return applied;
			},
		};
	});
let line = 0;
const result = await runGateChecksOperation(
	project,
	{ itemId, actor, executorId, codeRoot: project, expectedRevision, reason: "worker" },
	() => {
		if (String(line++) === moment) die();
	},
);
console.log(JSON.stringify({ outcome: result.outcome, reasonCode: result.reasonCode }));
