import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentDirection, resolveDirection } from "../agent-direction/service.js";
import { createExecutionRun } from "../execution-runs/store.js";
import { createWorkflowDefinition, createWorkflowDraft, updateWorkflowDraft } from "../workflow-versions/service.js";
import { publishSigned } from "./publish-signed.js";
import { fixtureDir, useWorkspaceFixture } from "./workspace-fixture.js";

/**
 * ITEM-13: a real Letra workspace for the adversarial-agent suite, in a temp
 * directory. The helpers below are the ones `domain-operations/service.test.ts`
 * uses to build its own controlled workspaces; they are copied here because that
 * file does not export them.
 */
const roots: string[] = [];

/** Removes every workspace built since the last call. */
export function cleanupAdversaryWorkspaces(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

export function baseWorkspace(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-domain-operation-"));
	useWorkspaceFixture(root);
	roots.push(root);
	mkdirSync(join(fixtureDir(root), "specs", "controlled-operation"), { recursive: true });
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(join(fixtureDir(root), "identity", "local.json"), JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "test-host", createdAt: new Date().toISOString() }));
	writeFileSync(
		join(fixtureDir(root), "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Controlled operations",
				createdAt: "2026-07-04T00:00:00.000Z",
				updatedAt: "2026-07-04T00:00:00.000Z",
				stages: [
					{ id: "code", name: "Code", order: 0, zone: "doing", transitions: [{ target: "review" }] },
					{ id: "review", name: "Review", order: 1, zone: "doing" },
				],
				items: [
					{
						id: "ITEM-1",
						description: "Controlled operation",
						stage: "code",
						spec: "controlled-operation",
						createdAt: "2026-07-04T00:00:00.000Z",
					},
				],
				primaryItemId: "ITEM-1",
				tools: [],
			},
			null,
			2,
		),
	);
	writeFileSync(
		join(fixtureDir(root), "specs", "controlled-operation", "spec.md"),
		"# Spec\n\n## Outcome\n\nControlled operation with enough detail for validation.\n\n" +
			"## Acceptance Criteria\n\n- [ ] **AC1**: operation is controlled\n",
	);
	return root;
}

export function configureHarness(root: string, codeGate?: string): void {
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
	workflow.template = "controlled-flow";
	workflow.harnessVersion = "v0.2.0";
	workflow.stages[0].allow = ["review"];
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
	const harness = join(fixtureDir(root), "harness", "v0.2.0");
	mkdirSync(join(harness, "flows"), { recursive: true });
	mkdirSync(join(harness, "gates"), { recursive: true });
	mkdirSync(join(harness, "roles"), { recursive: true });
	writeFileSync(
		join(harness, "flows", "controlled-flow.yaml"),
		[
			"id: controlled-flow",
			"version: 1.0.0",
			"name: Controlled Flow",
			"description: test",
			"defaultPolicy: default",
			"stages:",
			"  - id: code",
			"    name: Code",
			"    order: 0",
			"    zone: doing",
			"    agents: [\"implementer\"]",
			"    transitions:",
			"      - target: review",
			...(codeGate ? [`    gate: gates/${codeGate}.yaml`] : []),
			"  - id: review",
			"    name: Review",
			"    order: 1",
			"    zone: doing",
			"    agents: [\"reviewer\"]",
			"    rework:",
			"      target: code",
			"      allowed_actors: [\"reviewer\"]",
			"      create_ac: true",
		].join("\n"),
	);
}

export function configurePassageRuntimeBindings(root: string, includeDestination = true, destinationIdentityId = "reviewer"): void {
	const harnessRoot = join(fixtureDir(root), "harness", "v0.2.0");
	mkdirSync(join(harnessRoot, "executors"), { recursive: true });
	writeFileSync(join(harnessRoot, "executors", "registry.yaml"), [
		"executors:",
		"  - id: codex",
		"    label: Codex",
		"    capabilities:",
		"      - code",
		"      - review",
		"    priority: 1",
		"  - id: opencode",
		"    label: OpenCode",
		"    capabilities:",
		"      - code",
		"      - review",
		"    priority: 2",
		"stageExecutorPreferences:",
		"  code:",
		"    - codex",
		"  review:",
		"    - opencode",
		"    - codex",
	].join("\n"));
	writeFileSync(join(fixtureDir(root), "agents.json"), JSON.stringify({
		version: "1",
		updatedAt: new Date().toISOString(),
		agents: [
			{ id: "implementer", displayName: "Implementer", role: "implementer", roleIds: ["implementer"], bio: "", avatar: { type: "initials", value: "IM" }, color: "blue", skills: [], status: "offline", stageBindings: ["code"], adapterHints: {} },
			{ id: destinationIdentityId, displayName: "Reviewer", role: "reviewer", roleIds: ["reviewer"], bio: "", avatar: { type: "initials", value: "RV" }, color: "blue", skills: [], status: "offline", stageBindings: ["review"], adapterHints: {} },
		],
		runtimeBindings: [
			{ version: "1", id: "implementer:implementer:codex", identityId: "implementer", roleId: "implementer", executorId: "codex", capabilities: ["read_code", "write_code", "run_tests"], stageIds: ["code"], availability: "online-required", harnessVersion: "v0.2.0" },
			...(includeDestination ? [
			{ version: "1", id: `${destinationIdentityId}:reviewer:opencode`, identityId: destinationIdentityId, roleId: "reviewer", executorId: "opencode", capabilities: ["read_code", "review_code", "run_tests"], stageIds: ["review", "done"], availability: "online-required", harnessVersion: "v0.2.0" },
			{ version: "1", id: `${destinationIdentityId}:reviewer:codex`, identityId: destinationIdentityId, roleId: "reviewer", executorId: "codex", capabilities: ["read_code", "review_code", "run_tests"], stageIds: ["review", "done"], availability: "online-required", harnessVersion: "v0.2.0" },
			] : []),
		],
	}, null, 2));
}

export type ClaimState = "live" | "other-executor" | "expired" | "none";

export interface AdversaryWorkspaceOptions {
	/** The `code` stage has the blocking human gate `human-review`. */
	humanGate?: boolean;
	/** Who holds the claim on ITEM-1 (`implementer` on `codex`, unless said otherwise). */
	claim?: ClaimState;
	/** Whether the item's acceptance criteria are already done. */
	acsDone?: boolean;
}

export interface AdversaryWorkspace {
	root: string;
	itemId: string;
	/** The Run waiting on the human gate, when there is one. */
	runId: string | undefined;
	/** The state file of the temp workspace (never the developer's own). */
	statePath: string;
	/** The revision the operations compare, as the agent would read it. */
	revision: () => string;
}

export const ADVERSARY_ITEM_ID = "ITEM-1";

/**
 * ITEM-1 sits in `review`, where the harness flow allows `reviewer` to send it
 * back to `code` (rework). The claim is the reviewer's, or absent.
 */
export function reworkWorkspace(claim: "reviewer" | "none"): { root: string; itemId: string; statePath: string; revision: () => string } {
	const root = baseWorkspace();
	configureHarness(root);
	const statePath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(statePath, "utf8"));
	const item = workflow.items[0];
	item.stage = "review";
	if (claim === "reviewer") {
		Object.assign(item, {
			claimedBy: "reviewer",
			claimExecutorId: "codex",
			claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
	}
	writeFileSync(statePath, JSON.stringify(workflow, null, 2));
	const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
	writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
	return { root, itemId: ADVERSARY_ITEM_ID, statePath, revision: () => resolveAgentDirection(root, ADVERSARY_ITEM_ID).revision };
}

/**
 * A workspace whose first stage (`code`) is open to every actor and whose
 * second (`review`) is `human-only`, so creating an item there is the person's
 * decision alone.
 */
export function humanOnlyStageWorkspace(): { root: string; revision: () => string; statePath: string } {
	const root = baseWorkspace();
	const created = createWorkflowDefinition(root, {
		name: "Human-only stage",
		actor: "human:owner",
		content: {
			name: "Human-only stage",
			initialStageId: "code",
			stages: [
				{ id: "code", transitions: [{ target: "review" }] },
				{ id: "review", actors: "human-only", final: true },
			],
		},
	});
	const draft = createWorkflowDraft(root, created.definition.id, "human:owner");
	publishSigned(root, created.definition.id, {
		expectedRevision: draft.revision,
		actor: "human:owner",
		reason: "Publish the human-only stage workflow.",
	});
	return {
		root,
		statePath: join(fixtureDir(root), "workflow.json"),
		revision: () => resolveDirection(root).revision,
	};
}

/**
 * A workspace where `implementer` (on `codex`) works ITEM-1 in `code` and hands
 * it to `reviewer`. With `humanGate`, `code` is guarded by a blocking human
 * gate and ITEM-1 has a Run waiting for the person.
 */
export function adversaryWorkspace(options: AdversaryWorkspaceOptions = {}): AdversaryWorkspace {
	const { humanGate = false, claim = "live", acsDone = true } = options;
	const root = baseWorkspace();
	configureHarness(root);
	configurePassageRuntimeBindings(root);
	const created = createWorkflowDefinition(root, {
		name: "Adversary flow",
		actor: "human:owner",
		content: {
			name: "Adversary flow",
			initialStageId: "code",
			stages: [
				{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] },
				{ id: "review", allow: ["reviewer"], preferredExecutor: "opencode", transitions: [{ target: "done" }] },
				{ id: "done", allow: ["reviewer"], final: true },
			],
		},
	});
	let expectedRevision = 1;
	if (humanGate) {
		const draft = createWorkflowDraft(root, created.definition.id, "human:owner");
		const content = structuredClone(draft.content);
		// The stages are the ones declared above, in that order: the work stage, then the review stage.
		const [codeStage, reviewStage] = content.stages;
		if (!codeStage || !reviewStage) throw new Error("the adversary workflow lost its stages");
		codeStage.gate = "human-review";
		reviewStage.hooks = { on_enter: [{ action: "capture_baseline", auto: true, requiresClaim: false }] };
		const gateDir = join(fixtureDir(root), "harness", "v0.2.0", "gates");
		mkdirSync(gateDir, { recursive: true });
		writeFileSync(
			join(gateDir, "human-review.yaml"),
			"id: human-review\nname: Human Review\ntype: human\nblocking: true\nblocksHandoff: true\ndescription: Explicit human approval\ndecisions:\n  approve: review\n",
		);
		updateWorkflowDraft(root, created.definition.id, { expectedRevision: draft.revision, actor: "human:owner", content });
		expectedRevision = draft.revision + 1;
	}
	const published = publishSigned(root, created.definition.id, {
		expectedRevision,
		actor: "human:owner",
		reason: "Publish the adversary workflow.",
	});
	const rolesRoot = join(fixtureDir(root), "harness", "v0.2.0", "roles");
	mkdirSync(rolesRoot, { recursive: true });
	writeFileSync(join(rolesRoot, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
	writeFileSync(join(rolesRoot, "reviewer.yaml"), "id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\n  - done\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n");

	const statePath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(statePath, "utf8"));
	const item = workflow.items[0];
	Object.assign(item, { workflowVersionId: published.id, workflowVersionNumber: published.number });
	if (claim !== "none") {
		Object.assign(item, {
			claimedBy: "implementer",
			claimExecutorId: claim === "other-executor" ? "opencode" : "codex",
			claimCapability: "write_code",
			claimRevision: "sha256:claim",
			claimExpiresAt: new Date(Date.now() + (claim === "expired" ? -60_000 : 60_000)).toISOString(),
			claimTtlMinutes: 30,
		});
	}
	writeFileSync(statePath, JSON.stringify(workflow, null, 2));
	if (acsDone) {
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
	}

	let runId: string | undefined;
	if (humanGate) {
		const now = new Date().toISOString();
		runId = "run-adversary-gate";
		createExecutionRun(root, {
			id: runId,
			workspaceId: fixtureDir(root),
			itemId: ADVERSARY_ITEM_ID,
			binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" },
			authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-adversary", grantedAt: now, revision: "sha256:grant" },
			workflowVersionId: published.id,
			workflowStageId: "code",
			cycle: { number: 1, startedAt: now, endedAt: null },
			lease: null,
			revision: 1,
			directionRevision: "sha256:direction",
			createdAt: now,
			updatedAt: now,
			result: null,
			handoffs: [],
			gateDecisions: [],
			evidence: [],
			status: "waiting-human" as const,
		});
	}
	const revision = () =>
		runId ? resolveDirection(root, { runId }).revision : resolveAgentDirection(root, ADVERSARY_ITEM_ID).revision;
	return { root, itemId: ADVERSARY_ITEM_ID, runId, statePath, revision };
}
