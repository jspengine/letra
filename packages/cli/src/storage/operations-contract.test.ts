/**
 * ITEM-140 AC3: the same operation suite, against every adapter of the
 * operational store, with the same result.
 *
 * Each adapter runs the chain of agent operations (claim, update, link,
 * execution event, evidence, validation, complete AC, security review,
 * rework, handoff, passage) plus a stale-revision refusal and an idempotent
 * replay, on the bench workspace. For each step it records the outcome and
 * checks that `afterRevision` is the revision the public query answers next.
 * The observations must be identical across adapters.
 *
 * To run the suite against a new adapter (ITEM-141: SQLite), add an entry to
 * ADAPTERS: `install` gets the fixture root, whose state the bench fixture
 * wrote with the file adapter, and returns a function that restores the
 * previous adapter.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Workflow } from "../commands/flow-init.js";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import {
	claimOperation,
	completeAcOperation,
	linkItemSpecOperation,
	type OperationResult,
	recordExecutionEvent,
	requestHandoffOperation,
	requestPassageOperation,
	requestReworkOperation,
	runSecurityReviewOperation,
	runValidationOperation,
	submitEvidenceOperation,
	updateItemOperation,
} from "../domain-operations/service.js";
import { fixtureDir } from "../test/workspace-fixture.js";
import { createFileStore } from "./files/file-store.js";
import {
	createMemoryStore,
	databasePath,
	operationalStore,
	sqliteStoreFactory,
	useOperationalStore,
} from "./index.js";

interface Adapter {
	name: string;
	install: (root: string) => () => void;
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});
}

/** The memory adapter, seeded with the state the fixture wrote, so both adapters start equal. */
function seededMemory(root: string): () => void {
	const files = createFileStore(root);
	const snapshot = files.read();
	const reports = join(fixtureDir(root), "reports", "security");
	const documents = Object.fromEntries(
		filesUnder(reports).map((file) => [
			`reports/security/${file.slice(reports.length + 1).replace(/\\/g, "/")}`,
			readFileSync(file, "utf8"),
		]),
	);
	const store = createMemoryStore({
		workflow: snapshot.workflow,
		runs: snapshot.runs,
		documents,
		audit: files.audit(),
	});
	return useOperationalStore(() => store);
}

/** ITEM-141: the same state in `letra.db`, written through the SQLite adapter, so every adapter starts equal. */
function seededSqlite(root: string): () => void {
	const files = createFileStore(root);
	const snapshot = files.read();
	const reports = join(fixtureDir(root), "reports", "security");
	const documents = Object.fromEntries(
		filesUnder(reports).map((file) => [
			`reports/security/${file.slice(reports.length + 1).replace(/\\/g, "/")}`,
			readFileSync(file, "utf8"),
		]),
	);
	const sqlite = sqliteStoreFactory(root);
	sqlite.apply({
		decide: () => ({
			result: null,
			workflow: snapshot.workflow ?? undefined,
			runs: snapshot.runs,
			documents,
			audit: files.audit(),
		}),
	});
	expect(existsSync(databasePath(root))).toBe(true);
	return useOperationalStore(sqliteStoreFactory);
}

const ADAPTERS: Adapter[] = [
	{ name: "files", install: () => () => {} },
	{ name: "memory", install: seededMemory },
	{ name: "sqlite", install: seededSqlite },
];

const common = { actor: "implementer", executorId: "bench" };
let updateRevision = "";
type Step = (context: { root: string; runId: string; expectedRevision: string }) =>
	| Promise<OperationResult>
	| OperationResult;

const STEPS: Array<[string, Step]> = [
	[
		"claim",
		({ root, expectedRevision }) =>
			claimOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				...common,
				capability: "write_code",
				ttlMinutes: 60,
				expectedRevision,
				reason: "contract: claim",
			}),
	],
	[
		"stale revision",
		({ root }) =>
			updateItemOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				description: "never written",
				actor: "implementer",
				expectedRevision: `sha256:${"0".repeat(64)}`,
				reason: "contract: stale",
			}),
	],
	[
		"update_item",
		({ root, expectedRevision }) => {
			updateRevision = expectedRevision;
			return updateItemOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				description: "Primary benchmark item (edited)",
				actor: "implementer",
				expectedRevision,
				reason: "contract: update",
				idempotencyKey: "contract-update",
			});
		},
	],
	// The same call again (same key, same input): the recorded answer, not a second write.
	[
		"update_item replay",
		({ root }) =>
			updateItemOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				description: "Primary benchmark item (edited)",
				actor: "implementer",
				expectedRevision: updateRevision,
				reason: "contract: update",
				idempotencyKey: "contract-update",
			}),
	],
	[
		"idempotency key reused",
		({ root, expectedRevision }) =>
			updateItemOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				description: "another input",
				actor: "implementer",
				expectedRevision,
				reason: "contract: reuse",
				idempotencyKey: "contract-update",
			}),
	],
	[
		"link_item_spec",
		({ root, runId, expectedRevision }) =>
			linkItemSpecOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				specId: "bench-refusal",
				runId,
				...common,
				expectedRevision,
				reason: "contract: link",
			}),
	],
	[
		"execution_event",
		({ root, expectedRevision }) =>
			recordExecutionEvent(root, {
				itemId: FIXTURE_ITEM_ID,
				status: "started",
				...common,
				expectedRevision,
				reason: "contract: event",
			}),
	],
	[
		"submit_evidence",
		({ root, expectedRevision }) =>
			submitEvidenceOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				evidence: [{ kind: "command", value: "npm test", source: "vitest" }],
				...common,
				expectedRevision,
				reason: "contract: evidence",
			}),
	],
	[
		"validate",
		({ root, runId, expectedRevision }) =>
			runValidationOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				runId,
				...common,
				expectedRevision,
				reason: "contract: validate",
			}),
	],
	[
		"complete_ac",
		({ root, runId, expectedRevision }) =>
			completeAcOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC1",
				runId,
				evidence: ["contract evidence"],
				...common,
				expectedRevision,
				reason: "contract: complete AC1",
			}),
	],
	[
		"security_review",
		({ root, expectedRevision }) =>
			runSecurityReviewOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				...common,
				expectedRevision,
				reason: "contract: security review",
			}),
	],
	[
		"request_rework",
		({ root, expectedRevision }) =>
			requestReworkOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acceptanceCriteria: [{ description: "contract: fix something" }],
				actor: "reviewer",
				expectedRevision,
				reason: "contract: rework",
			}),
	],
	[
		"request_handoff",
		({ root, expectedRevision }) =>
			requestHandoffOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				to: "reviewer",
				summary: "contract: handoff",
				evidence: ["contract evidence"],
				...common,
				expectedRevision,
				reason: "contract: handoff",
			}),
	],
	[
		"request_passage",
		({ root, runId, expectedRevision }) =>
			requestPassageOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				to: "reviewer",
				targetStageId: "review",
				summary: "contract: passage",
				evidence: ["contract evidence"],
				runId,
				...common,
				expectedRevision,
				reason: "contract: passage",
			}),
	],
];

interface Observation {
	outcomes: string[];
	revisionMismatches: string[];
	final: {
		stage: string | undefined;
		claimedBy: string | undefined;
		runs: string[];
		auditActions: number;
	};
}

/** The state files of the file adapter, as bytes: a run against another adapter must leave them untouched. */
function stateFiles(root: string): Record<string, string> {
	const dir = fixtureDir(root);
	const paths = [
		join(dir, "workflow.json"),
		join(dir, "runtime", "runs.json"),
		join(dir, "operations", "idempotency.json"),
		...filesUnder(join(dir, "session-log")),
	];
	return Object.fromEntries(
		paths.filter((path) => existsSync(path)).map((path) => [path, readFileSync(path, "utf8")]),
	);
}

async function observe(root: string): Promise<Observation> {
	const query = () => resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision;
	const outcomes: string[] = [];
	const revisionMismatches: string[] = [];
	for (const [name, step] of STEPS) {
		const runId =
			operationalStore(root)
				.read()
				.runs.find((run) => run.itemId === FIXTURE_ITEM_ID)?.id ?? "";
		const result = await step({ root, runId, expectedRevision: query() });
		outcomes.push(`${name}: ${result.outcome}/${result.reasonCode}`);
		// A replay answers what the first call answered, revision included.
		if (!name.endsWith("replay") && result.afterRevision !== query())
			revisionMismatches.push(name);
	}
	const snapshot = operationalStore(root).read();
	const item = (snapshot.workflow as Workflow).items.find(
		(entry) => entry.id === FIXTURE_ITEM_ID,
	);
	return {
		outcomes,
		revisionMismatches,
		final: {
			stage: item?.stage,
			claimedBy: item?.claimedBy,
			runs: snapshot.runs
				.filter((run) => run.itemId === FIXTURE_ITEM_ID)
				.map((run) => `${run.status}@${run.revision}`),
			auditActions: operationalStore(root)
				.audit()
				.filter((entry) => entry.itemId === FIXTURE_ITEM_ID).length,
		},
	};
}

describe("operations against every store adapter (ITEM-140 AC3)", () => {
	const observations = new Map<string, Observation>();
	const roots: string[] = [];
	afterAll(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	for (const adapter of ADAPTERS) {
		it(`runs the operation chain on the ${adapter.name} adapter`, async () => {
			const root = createBenchFixture();
			roots.push(root);
			const filesBefore = stateFiles(root);
			const restore = adapter.install(root);
			let observation: Observation;
			try {
				observation = await observe(root);
			} finally {
				restore();
			}
			observations.set(adapter.name, observation);
			expect(observation.revisionMismatches).toEqual([]);
			expect(observation.outcomes).toContain("stale revision: rejected/DIRECTION_STALE");
			expect(observation.outcomes).toEqual(
				expect.arrayContaining([
					"claim: accepted/CLAIM_ACCEPTED",
					"update_item: accepted/ITEM_UPDATED",
					"update_item replay: accepted/ITEM_UPDATED",
					"idempotency key reused: rejected/IDEMPOTENCY_KEY_CONFLICT",
					"complete_ac: accepted/AC_COMPLETED",
				]),
			);
			// Another adapter keeps the state elsewhere: the files must be exactly as the fixture left them.
			if (adapter.name !== "files") expect(stateFiles(root)).toEqual(filesBefore);
		}, 180_000);
	}

	it("answers the same on every adapter", () => {
		const [reference, ...others] = ADAPTERS.map((adapter) => observations.get(adapter.name));
		expect(reference).toBeDefined();
		for (const other of others) expect(other).toEqual(reference);
	});
});
