/**
 * ITEM-71: a workspace with a published flow that has a ready queue, two staffed flow
 * stages and an end, to ask `next_work` against.
 *
 *   ideia   (preparation)
 *   pronto  (ready)        the queue `fazer` pulls from
 *   fazer   (flow)         implementer; `wip` and `pull` as the test declares
 *   revisar (flow)         reviewer
 *   fim     (done)
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PullOrder } from "@letra/types";
import type { Item } from "../commands/flow-init.js";
import { signLocalOperation } from "../identity/signing.js";
import {
	createWorkflowDefinition,
	getWorkflowDraft,
	publishWorkflowDraft,
	workflowPublicationDetails,
} from "../workflow-versions/service.js";
import { fixtureDir, useWorkspaceFixture } from "./workspace-fixture.js";

export const QUEUE = { prep: "ideia", ready: "pronto", work: "fazer", review: "revisar", done: "fim" } as const;
const DATE = "2026-07-04T00:00:00.000Z";

export interface QueueOptions {
	items: Array<Partial<Item> & { id: string; stage: string }>;
	wip?: number;
	order?: PullOrder;
	/** The order declared by the second flow stage (it only matters to `downstream-first`). */
	reviewOrder?: PullOrder;
}

function flowYaml(): string {
	return [
		"id: queue-flow",
		"version: 1.0.0",
		"name: Queue Flow",
		"description: a ready queue and two staffed flow stages",
		"defaultPolicy: default",
		"stages:",
		`  - id: ${QUEUE.prep}`,
		"    name: Ideia",
		"    order: 0",
		"    zone: preparation",
		"    transitions:",
		`      - target: ${QUEUE.ready}`,
		"        commitment: true",
		`  - id: ${QUEUE.ready}`,
		"    name: Pronto",
		"    order: 1",
		"    zone: ready",
		"    transitions:",
		`      - target: ${QUEUE.work}`,
		`  - id: ${QUEUE.work}`,
		"    name: Fazer",
		"    order: 2",
		"    zone: flow",
		'    agents: ["implementer"]',
		"    transitions:",
		`      - target: ${QUEUE.review}`,
		`  - id: ${QUEUE.review}`,
		"    name: Revisar",
		"    order: 3",
		"    zone: flow",
		'    agents: ["reviewer"]',
		"    transitions:",
		`      - target: ${QUEUE.done}`,
		`  - id: ${QUEUE.done}`,
		"    name: Fim",
		"    order: 4",
		"    zone: done",
	].join("\n");
}

export function createQueueWorkspace(options: QueueOptions): string {
	const root = mkdtempSync(join(tmpdir(), "letra-queue-"));
	useWorkspaceFixture(root);
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(root), "identity", "local.json"),
		JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "queue-host", createdAt: DATE }),
	);
	const stages = [
		{ id: QUEUE.prep, name: "Ideia", order: 0, zone: "preparation" },
		{ id: QUEUE.ready, name: "Pronto", order: 1, zone: "ready" },
		{ id: QUEUE.work, name: "Fazer", order: 2, zone: "flow", allow: ["implementer"] },
		{ id: QUEUE.review, name: "Revisar", order: 3, zone: "flow", allow: ["reviewer"] },
		{ id: QUEUE.done, name: "Fim", order: 4, zone: "done" },
	];
	writeFileSync(
		join(fixtureDir(root), "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Queue",
				createdAt: DATE,
				updatedAt: DATE,
				template: "queue-flow",
				harnessVersion: "v0.2.0",
				stages,
				items: options.items.map((item) => ({ description: `Item ${item.id}`, createdAt: DATE, ...item })),
				tools: [],
			},
			null,
			2,
		),
	);
	const harness = join(fixtureDir(root), "harness", "v0.2.0");
	for (const dir of ["flows", "gates", "roles"]) mkdirSync(join(harness, dir), { recursive: true });
	writeFileSync(join(harness, "flows", "queue-flow.yaml"), flowYaml());
	writeFileSync(
		join(harness, "roles", "implementer.yaml"),
		`id: implementer\nlabel: Implementer\nallowedStages:\n  - ${QUEUE.work}\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n`,
	);
	writeFileSync(
		join(harness, "roles", "reviewer.yaml"),
		`id: reviewer\nlabel: Reviewer\nallowedStages:\n  - ${QUEUE.review}\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n`,
	);

	const created = createWorkflowDefinition(root, {
		name: "Queue",
		actor: "human:owner",
		content: {
			name: "Queue",
			initialStageId: QUEUE.prep,
			stages: [
				{ id: QUEUE.prep, zone: "preparation", transitions: [{ target: QUEUE.ready, commitment: true }] },
				{ id: QUEUE.ready, zone: "ready", transitions: [{ target: QUEUE.work }] },
				{
					id: QUEUE.work,
					zone: "flow",
					allow: ["implementer"],
					...(options.wip !== undefined ? { wip: options.wip } : {}),
					pull: { from: QUEUE.ready, ...(options.order ? { order: options.order } : {}) },
					transitions: [{ target: QUEUE.review }],
				},
				{
					id: QUEUE.review,
					zone: "flow",
					allow: ["reviewer"],
					...(options.reviewOrder ? { pull: { from: QUEUE.ready, order: options.reviewOrder } } : {}),
					transitions: [{ target: QUEUE.done }],
				},
				{ id: QUEUE.done, zone: "done", final: true },
			],
		} as never,
	});
	const reason = "Publish the queue workflow.";
	const proof = signLocalOperation(
		root,
		"human:owner",
		"workflow.publish",
		workflowPublicationDetails(getWorkflowDraft(root, created.definition.id).content, reason),
	);
	const published = publishWorkflowDraft(root, created.definition.id, {
		expectedRevision: 1,
		actor: "human:owner",
		reason,
		proof,
	});
	const path = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(path, "utf8")) as { items: Array<Record<string, unknown>> };
	for (const item of workflow.items) {
		item.workflowVersionId = published.id;
		item.workflowVersionNumber = published.number;
	}
	writeFileSync(path, JSON.stringify(workflow, null, 2));
	return root;
}
