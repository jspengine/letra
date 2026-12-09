/**
 * ITEM-73 (spec motor-sem-nomes-de-estagio), AC5: a workspace whose stages have
 * none of the template's ids and that has an extra stage in each zone.
 *
 *   triagem   (preparation)  the entry of the flow, where an item is created
 *   fazer     (flow)         the implementer's work
 *   revisar   (flow)         the reviewer's work
 *   auditar   (flow)         an extra stage nobody told the engine about
 *   entregue  (done)         the end
 *   arquivo   (done)         an extra end
 *
 * If the engine decided anything by the name of a stage, this workspace breaks.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signLocalOperation } from "../identity/signing.js";
import {
	createWorkflowDefinition,
	getWorkflowDraft,
	publishWorkflowDraft,
	workflowPublicationDetails,
} from "../workflow-versions/service.js";
import { fixtureDir, useWorkspaceFixture } from "./workspace-fixture.js";

export const RENAMED = {
	entry: "triagem",
	work: "fazer",
	review: "revisar",
	extraFlow: "auditar",
	end: "entregue",
	extraEnd: "arquivo",
} as const;

export const RENAMED_ITEM_ID = "ITEM-1";
export const RENAMED_SPEC = "renamed-spec";
const FIXED_DATE = "2026-07-04T00:00:00.000Z";

function flowYaml(): string {
	return [
		"id: renamed-flow",
		"version: 1.0.0",
		"name: Renamed Flow",
		"description: every stage renamed, one extra per zone",
		"defaultPolicy: default",
		"stages:",
		`  - id: ${RENAMED.entry}`,
		"    name: Triagem",
		"    order: 0",
		"    zone: preparation",
		"    transitions:",
		`      - target: ${RENAMED.work}`,
		`  - id: ${RENAMED.work}`,
		"    name: Fazer",
		"    order: 1",
		"    zone: flow",
		'    agents: ["implementer"]',
		"    transitions:",
		`      - target: ${RENAMED.review}`,
		`  - id: ${RENAMED.review}`,
		"    name: Revisar",
		"    order: 2",
		"    zone: flow",
		'    agents: ["reviewer"]',
		"    transitions:",
		`      - target: ${RENAMED.extraFlow}`,
		`      - target: ${RENAMED.end}`,
		`      - target: ${RENAMED.extraEnd}`,
		`  - id: ${RENAMED.extraFlow}`,
		"    name: Auditar",
		"    order: 3",
		"    zone: flow",
		'    agents: ["reviewer"]',
		"    transitions:",
		`      - target: ${RENAMED.end}`,
		`  - id: ${RENAMED.end}`,
		"    name: Entregue",
		"    order: 4",
		"    zone: done",
		`  - id: ${RENAMED.extraEnd}`,
		"    name: Arquivo",
		"    order: 5",
		"    zone: done",
	].join("\n");
}

/** Builds the workspace in a fresh temp directory (direct layout) and returns its root. */
export function createRenamedWorkspace(options: { itemStage?: string } = {}): string {
	const root = mkdtempSync(join(tmpdir(), "letra-renamed-"));
	useWorkspaceFixture(root);
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(root), "identity", "local.json"),
		JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "renamed-host", createdAt: FIXED_DATE }),
	);
	const specDir = join(fixtureDir(root), "specs", RENAMED_SPEC);
	mkdirSync(specDir, { recursive: true });
	writeFileSync(
		join(specDir, "spec.md"),
		["# Spec: renamed", "", "## Outcome", "Prove the engine does not know stage names.", "", "## Acceptance Criteria", "- [ ] **AC1**: the first thing", "- [ ] **AC2**: the second thing", ""].join("\n"),
	);

	const stages = [
		{ id: RENAMED.entry, name: "Triagem", order: 0, zone: "preparation" },
		{ id: RENAMED.work, name: "Fazer", order: 1, zone: "flow", allow: ["implementer"] },
		{ id: RENAMED.review, name: "Revisar", order: 2, zone: "flow", allow: ["reviewer"] },
		{ id: RENAMED.extraFlow, name: "Auditar", order: 3, zone: "flow", allow: ["reviewer"] },
		{ id: RENAMED.end, name: "Entregue", order: 4, zone: "done" },
		{ id: RENAMED.extraEnd, name: "Arquivo", order: 5, zone: "done" },
	];
	writeFileSync(
		join(fixtureDir(root), "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Renamed",
				createdAt: FIXED_DATE,
				updatedAt: FIXED_DATE,
				template: "renamed-flow",
				harnessVersion: "v0.2.0",
				stages,
				items: [
					{
						id: RENAMED_ITEM_ID,
						description: "Primary renamed item",
						stage: options.itemStage ?? RENAMED.work,
						spec: RENAMED_SPEC,
						createdAt: FIXED_DATE,
					},
				],
				tools: [],
			},
			null,
			2,
		),
	);

	const harness = join(fixtureDir(root), "harness", "v0.2.0");
	for (const dir of ["flows", "gates", "roles"]) mkdirSync(join(harness, dir), { recursive: true });
	writeFileSync(join(harness, "flows", "renamed-flow.yaml"), flowYaml());
	writeFileSync(
		join(harness, "roles", "implementer.yaml"),
		`id: implementer\nlabel: Implementer\nallowedStages:\n  - ${RENAMED.work}\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n`,
	);
	writeFileSync(
		join(harness, "roles", "reviewer.yaml"),
		`id: reviewer\nlabel: Reviewer\nallowedStages:\n  - ${RENAMED.review}\n  - ${RENAMED.extraFlow}\n  - ${RENAMED.end}\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n`,
	);
	publishRenamedWorkflow(root);
	return root;
}

function publishRenamedWorkflow(root: string): void {
	const created = createWorkflowDefinition(root, {
		name: "Renamed",
		actor: "human:owner",
		content: {
			name: "Renamed",
			initialStageId: RENAMED.entry,
			stages: [
				{ id: RENAMED.entry, zone: "preparation", transitions: [{ target: RENAMED.work }] },
				{ id: RENAMED.work, zone: "flow", allow: ["implementer"], transitions: [{ target: RENAMED.review }] },
				{ id: RENAMED.review, zone: "flow", allow: ["reviewer"], transitions: [{ target: RENAMED.extraFlow }, { target: RENAMED.end }, { target: RENAMED.extraEnd }] },
				{ id: RENAMED.extraFlow, zone: "flow", allow: ["reviewer"], transitions: [{ target: RENAMED.end }] },
				{ id: RENAMED.end, zone: "done", allow: ["reviewer"], final: true },
				{ id: RENAMED.extraEnd, zone: "done", allow: ["reviewer"], final: true },
			],
		},
	});
	const reason = "Publish the renamed workflow.";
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
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8")) as { items: Array<Record<string, unknown>> };
	for (const item of workflow.items) {
		item.workflowVersionId = published.id;
		item.workflowVersionNumber = published.number;
	}
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
}
