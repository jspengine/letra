import { flowBoard } from "../commands/flow-board.js";
import { prepareInitialWorkflowVersion } from "../workflow-versions/bootstrap.js";
import { resolveLocalIdentity } from "../identity/service.js";
import { publishSigned } from "../test/publish-signed.js";
import { existsSync, mkdtempSync, mkdirSync, cpSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDirection, resolveDirection } from "../agent-direction/service.js";
import { clearWorkspaceCache, getLetraDir } from "../workspace/resolver.js";
import { operationalStore } from "../storage/index.js";
import { loadSessionLog } from "../session-log.js";
import {
	completeAcOperation,
	activateWorkOperation,
	createItemOperation,
	updateItemOperation,
	requestHandoffOperation,
	rollbackHandoffOperation,
	requestPassageOperation,
	requestTransitionOperation,
	requestReworkOperation,
	runValidationOperation,
	claimOperation,
	linkItemSpecOperation,
	recordExecutionEvent,
	runSecurityReviewOperation,
	decideGateOperation,
	migrateItemsOperation,
	migrationItemsSignedDetails,
	migrateRunWorkflowOperation,
} from "./service.js";
import operationCommand from "../commands/operation.js";
import { signLocalOperation } from "../identity/signing.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { createExecutionRun, readExecutionRuns, updateExecutionRun } from "../execution-runs/store.js";
import { createWorkflowDefinition, createWorkflowDraft, updateWorkflowDraft } from "../workflow-versions/service.js";
import { commitWorkspaceTransaction, setWorkspaceTransactionFailureInjectorForTests } from "../storage/files/workspace-transaction.js";
import { createHash, randomUUID } from "node:crypto";
import type { RepetitionPolicy } from "../workflow-versions/repetition-policy.js";
import { captureSecurityBaseline } from "../security/scoped-review.js";
import { baselineSnapshotPath, buildBaselineSnapshot, snapshotSha256 } from "../security/snapshot-store.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

const roots: string[] = [];

function fixture(): string {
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

/** ITEM-88: a baseline lives in its own file; the item keeps a reference. */
function seedBaseline(root: string, itemId: string, baseline = captureSecurityBaseline(root)): void {
	const snapshot = buildBaselineSnapshot(itemId, baseline);
	mkdirSync(join(fixtureDir(root), "reports", "security"), { recursive: true });
	writeFileSync(join(fixtureDir(root), snapshot.ref.path), snapshot.contents, "utf8");
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
	workflow.items.find((item: { id: string }) => item.id === itemId).securityBaselineRef = snapshot.ref;
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
}

/** The baseline a stored item references, read from its file with the hash checked. */
function storedBaseline(root: string, item: { securityBaselineRef?: { path: string; sha256: string } }): Record<string, unknown> {
	expect(item.securityBaselineRef).toBeDefined();
	const text = readFileSync(join(fixtureDir(root), item.securityBaselineRef!.path), "utf8");
	expect(snapshotSha256(text)).toBe(item.securityBaselineRef!.sha256);
	return JSON.parse(text);
}

function configureHarness(root: string, codeGate?: string): void {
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

function configurePassageRuntimeBindings(root: string, includeDestination = true, destinationIdentityId = "reviewer"): void {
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

function authorizedPassageFixture(
	claim: { actor?: string; capability?: string } = {},
	options: { operations?: Record<string, unknown>; includeDestination?: boolean; destinationIdentityId?: string; allowPending?: boolean; repetition?: RepetitionPolicy; reviewReturnPolicy?: RepetitionPolicy; timeoutExit?: boolean } = {},
) {
	const root = fixture();
	configureHarness(root);
	configurePassageRuntimeBindings(root, options.includeDestination !== false, options.destinationIdentityId);
	const created = createWorkflowDefinition(root, {
		name: "Role-separated passage",
		actor: "human:owner",
		content: {
			name: "Role-separated passage",
			operations: options.operations,
			initialStageId: "code",
			stages: [
				{ id: "code", allow: ["implementer"], transitions: [
					{ target: "review", ...(options.allowPending === undefined ? {} : { allowPendingAcceptanceCriteria: options.allowPending }), ...(options.repetition ? { repetition: options.repetition } : {}) },
					...(options.timeoutExit ? [{ target: "done" }] : []),
				] },
				{ id: "review", allow: ["reviewer"], preferredExecutor: "opencode", transitions: [
					...(options.reviewReturnPolicy ? [{ target: "code", repetition: options.reviewReturnPolicy }] : []),
					{ target: "done" },
				] },
				{ id: "done", allow: ["reviewer"], final: true },
			],
		},
	});
	const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish role-separated passage." });
	const rolesRoot = join(fixtureDir(root), "harness", "v0.2.0", "roles");
	writeFileSync(join(rolesRoot, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
	writeFileSync(join(rolesRoot, "reviewer.yaml"), "id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\n  - done\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n");
	const workflowPath = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
	Object.assign(workflow.items[0], {
		workflowVersionId: published.id,
		workflowVersionNumber: published.number,
		claimedBy: claim.actor ?? "implementer",
		claimExecutorId: "codex",
		claimCapability: claim.capability ?? "write_code",
		claimRevision: "sha256:claim",
		claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		claimTtlMinutes: 30,
	});
	writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
	const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
	writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
	const before = resolveAgentDirection(root, "ITEM-1");
	return {
		root,
		workflowId: created.definition.id,
		pinnedVersionId: published.id,
		input: {
			itemId: "ITEM-1",
			targetStageId: "review",
			to: "reviewer",
			actor: claim.actor ?? "implementer",
			executorId: "codex",
			summary: "Ready for review",
			evidence: ["tests passed"],
			expectedRevision: before.revision,
			reason: "Implementation is complete.",
		},
	};
}

afterEach(() => {
	setHumanPresenceConfirmerForTests(null);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("domain operations", () => {
	it("creates an item against the current unassigned direction revision", async () => {
		const root = fixture();
		const before = resolveDirection(root);
		expect(before.assignment).toEqual({ status: "unassigned" });
		expect(before.revision).not.toBe(resolveAgentDirection(root).revision);

		const result = await createItemOperation(root, {
			id: "ITEM-2",
			description: "Create an item from the unassigned direction.",
			stage: "code",
			expectedRevision: before.revision,
			reason: "Create item with the revision returned by get_direction.",
			actor: "human:owner",
		});

		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_CREATED", beforeRevision: before.revision });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "ITEM-2", stage: "code" })]),
		);
	});

	describe("item creation is governed only by the stage's actors (ADR workflow-como-fonte-unica-de-politica)", () => {
		/** Publishes a version where `code` is open to everyone and `review` is human-only. */
		function stageActorsFixture(): string {
			const root = fixture();
			const created = createWorkflowDefinition(root, {
				name: "Stage actors",
				actor: "human:owner",
				content: {
					name: "Stage actors",
					initialStageId: "code",
					stages: [
						{ id: "code", transitions: [{ target: "review" }] },
						{ id: "review", actors: "human-only", final: true },
					],
				},
			});
			const draft = createWorkflowDraft(root, created.definition.id, "human:owner");
			publishSigned(root, created.definition.id, { expectedRevision: draft.revision, actor: "human:owner", reason: "Publish stage actors workflow." });
			return root;
		}

		async function create(root: string, actor: string, stage: string, id: string, extra: Record<string, unknown> = {}) {
			return createItemOperation(root, {
				id,
				description: `Created by ${actor} in ${stage}.`,
				stage,
				expectedRevision: resolveDirection(root).revision,
				reason: "Create item through the canonical operation.",
				actor,
				...extra,
			});
		}

		it("lets an agent on the CLI create an item in a stage open to everyone, auditing the agent", async () => {
			const root = stageActorsFixture();
			const result = await create(root, "agent:claude-code", "code", "ITEM-2");
			expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_CREATED" });
			const audit = loadSessionLog(root).entries.find((entry) => entry.details?.reasonCode === "ITEM_CREATED");
			expect(JSON.stringify(audit)).toContain("agent:claude-code");
		});

		it("lets an MCP agent create an item without an active Run or claim", async () => {
			const root = stageActorsFixture();
			const result = await create(root, "mcp:analyst", "code", "ITEM-3", { executorId: "claude-code" });
			expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_CREATED" });
		});

		it("refuses an agent in a human-only stage and asks for a human, leaving the workflow untouched", async () => {
			const root = stageActorsFixture();
			const workflowPath = join(fixtureDir(root), "workflow.json");
			const itemsBefore = JSON.parse(readFileSync(workflowPath, "utf8")).items;
			for (const actor of ["agent:claude-code", "mcp:analyst"]) {
				const result = await create(root, actor, "review", "ITEM-4");
				expect(result).toMatchObject({ outcome: "rejected", reasonCode: "STAGE_HUMAN_ONLY", humanRequired: true });
			}
			expect(JSON.parse(readFileSync(workflowPath, "utf8")).items).toEqual(itemsBefore);
		});

		it("lets the verified local human create an item in a human-only stage", async () => {
			const root = stageActorsFixture();
			const result = await create(root, "human:owner", "review", "ITEM-5");
			expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_CREATED" });
		});

		it("refuses a human identity that does not match the local one, even in a stage open to everyone", async () => {
			const root = stageActorsFixture();
			const workflowPath = join(fixtureDir(root), "workflow.json");
			const itemsBefore = JSON.parse(readFileSync(workflowPath, "utf8")).items;
			const open = await create(root, "human:someone-else", "code", "ITEM-6");
			// The caller recovers alone, under its own identity: no human is needed.
			expect(open).toMatchObject({
				outcome: "rejected",
				reasonCode: "ACTOR_IDENTITY_MISMATCH",
				humanRequired: false,
				nextCommand: expect.stringContaining("letra flow backlog add"),
			});
			// Identity is checked before permission, also in a human-only stage.
			const reserved = await create(root, "human:someone-else", "review", "ITEM-7");
			expect(reserved).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_IDENTITY_MISMATCH", humanRequired: false });
			expect(JSON.parse(readFileSync(workflowPath, "utf8")).items).toEqual(itemsBefore);
		});

		describe("editing an item follows the same policy as creating it", () => {
			async function update(root: string, actor: string, itemId: string, description: string) {
				return updateItemOperation(root, {
					itemId,
					description,
					// Item operations compare the item's direction, not the workspace's.
					expectedRevision: resolveDirection(root, { itemId }).revision,
					reason: "Fix the item description.",
					actor,
				});
			}

			function descriptionOf(root: string, itemId: string): string | undefined {
				const workflow = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
				return workflow.items.find((item: { id: string }) => item.id === itemId)?.description;
			}

			it("lets an agent fix the description of an item in a stage open to everyone, auditing the agent", async () => {
				const root = stageActorsFixture();
				await create(root, "agent:claude-code", "code", "ITEM-2");
				for (const actor of ["agent:claude-code", "mcp:analyst"]) {
					const result = await update(root, actor, "ITEM-2", `Fixed by ${actor}.`);
					expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_UPDATED" });
					expect(descriptionOf(root, "ITEM-2")).toBe(`Fixed by ${actor}.`);
				}
				const audit = loadSessionLog(root).entries.filter((entry) => entry.details?.reasonCode === "ITEM_UPDATED");
				expect(JSON.stringify(audit)).toContain("agent:claude-code");
			});

			it("refuses an agent editing an item in a human-only stage, leaving it untouched", async () => {
				const root = stageActorsFixture();
				await create(root, "human:owner", "review", "ITEM-5");
				const original = descriptionOf(root, "ITEM-5");
				for (const actor of ["agent:claude-code", "mcp:analyst"]) {
					const result = await update(root, actor, "ITEM-5", "Changed by an agent.");
					expect(result).toMatchObject({ outcome: "rejected", reasonCode: "STAGE_HUMAN_ONLY", humanRequired: true });
				}
				expect(descriptionOf(root, "ITEM-5")).toBe(original);
			});

			it("lets the verified local human edit an item in a human-only stage", async () => {
				const root = stageActorsFixture();
				await create(root, "human:owner", "review", "ITEM-5");
				const result = await update(root, "human:owner", "ITEM-5", "Changed by the owner.");
				expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_UPDATED" });
				expect(descriptionOf(root, "ITEM-5")).toBe("Changed by the owner.");
			});

			it("refuses a human identity that does not match the local one before checking the stage", async () => {
				const root = stageActorsFixture();
				await create(root, "agent:claude-code", "code", "ITEM-2");
				const result = await update(root, "human:someone-else", "ITEM-2", "Forged edit.");
				expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_IDENTITY_MISMATCH", humanRequired: false });
				expect(descriptionOf(root, "ITEM-2")).toBe("Created by agent:claude-code in code.");
			});

			it("refuses an empty description", async () => {
				const root = stageActorsFixture();
				await create(root, "agent:claude-code", "code", "ITEM-2");
				const result = await update(root, "agent:claude-code", "ITEM-2", "   ");
				expect(result).toMatchObject({ outcome: "rejected", reasonCode: "DESCRIPTION_REQUIRED" });
				expect(descriptionOf(root, "ITEM-2")).toBe("Created by agent:claude-code in code.");
			});
		});
	});

	it("reclaims an expired Run using the same item direction revision returned by get_direction", async () => {
		const { root, pinnedVersionId } = authorizedPassageFixture();
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].claimExpiresAt = new Date(Date.now() - 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const now = new Date(Date.now() - 60_000).toISOString();
		const runId = "run-expired-claim-resume";
		createExecutionRun(root, {
			id: runId,
			workspaceId: fixtureDir(root),
			itemId: "ITEM-1",
			binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" },
			authorization: { kind: "claim", actorId: "implementer", referenceId: "expired-claim", grantedAt: now, revision: "sha256:expired" },
			workflowVersionId: pinnedVersionId,
			workflowStageId: "code",
			cycle: { number: 1, startedAt: now, endedAt: null },
			lease: { expiresAt: now, heartbeatAt: now, ttlMinutes: 30 },
			revision: 1,
			directionRevision: "sha256:expired",
			createdAt: now,
			updatedAt: now,
			result: null,
			handoffs: [],
			gateDecisions: [],
			evidence: [],
			status: "running",
		});
		const before = resolveDirection(root, { itemId: "ITEM-1" });

		const result = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			expectedRevision: before.revision,
			reason: "Resume the selected item after its prior Run lease expired.",
		});

		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		expect(readExecutionRuns(root).runs).toEqual([expect.objectContaining({ id: runId, status: "running", lease: expect.objectContaining({ expiresAt: expect.any(String) }) })]);
		expect(result.afterRevision).toBe(resolveDirection(root, { runId, executorId: "codex" }).revision);
	});

	it("links a spec with the same assigned Run revision returned by get_direction", async () => {
		const { root } = authorizedPassageFixture();
		mkdirSync(join(fixtureDir(root), "specs", "link-target"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "specs", "link-target", "spec.md"), "# Link target\n\n## Outcome\n\nLinked spec.\n");
		const beforeClaim = resolveDirection(root, { itemId: "ITEM-1" });
		const claimed = await claimOperation(root, {
			itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code",
			expectedRevision: beforeClaim.revision, reason: "Acquire the code-stage Run before linking the spec.",
		});
		expect(claimed).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		const runId = readExecutionRuns(root).runs[0]!.id;
		const beforeLink = resolveDirection(root, { runId, executorId: "codex" });
		const linked = await linkItemSpecOperation(root, {
			itemId: "ITEM-1", specId: "link-target", runId, executorId: "codex",
			actor: "mcp:codex-mcp-client", expectedRevision: beforeLink.revision,
			reason: "Link the existing spec through the revision-aware operation.",
		});
		expect(linked).toMatchObject({ outcome: "accepted", reasonCode: "SPEC_LINKED", linkedSpec: "link-target" });
		expect(linked.beforeRevision).toBe(beforeLink.revision);
		expect(linked.afterRevision).toBe(resolveDirection(root, { runId, executorId: "codex" }).revision);
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).specLinks["link-target"].path)
			.toBe("specs/link-target/spec.md");
	});

	it("authorizes the source role independently from an eligible destination role", () => {
		const { root, input } = authorizedPassageFixture();

		expect(readExecutionRuns(root).runs).toHaveLength(0);
		expect(requestPassageOperation(root, input)).toMatchObject({
			outcome: "accepted",
			reasonCode: "PASSAGE_COMPLETED",
			nextDirection: { item: { stage: "review" } },
		});
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff).toMatchObject({ executorId: "codex", to: "reviewer" });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff).not.toHaveProperty("targetExecutorId");
		expect(readExecutionRuns(root).runs).toHaveLength(0);
	});

	it("persists a successful finite-loop traversal and rejects the next attempt without a partial passage", () => {
		const { root, input, pinnedVersionId } = authorizedPassageFixture({}, {
			repetition: { mode: "finite", maxTraversals: 1 },
			reviewReturnPolicy: { mode: "finite", maxTraversals: 1 },
		});
		const passed = requestPassageOperation(root, input);
		expect(passed).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED", nextDirection: { item: { stage: "review" } } });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8"));
		const edgeKey = JSON.stringify([pinnedVersionId, "code", "review"]);
		expect(persisted.items[0].repetitionState[edgeKey]).toMatchObject({ count: 1 });

		const { root: retryRoot, input: retryInput, pinnedVersionId: retryVersionId } = authorizedPassageFixture({}, {
			repetition: { mode: "finite", maxTraversals: 1 },
			reviewReturnPolicy: { mode: "finite", maxTraversals: 1 },
		});
		const retryPath = join(fixtureDir(retryRoot), "workflow.json");
		const retryWorkflow = JSON.parse(readFileSync(retryPath, "utf8"));
		retryWorkflow.items[0].repetitionState = {
			[JSON.stringify([retryVersionId, "code", "review"])]: { count: 1, firstTraversalAt: new Date().toISOString() },
		};
		writeFileSync(retryPath, JSON.stringify(retryWorkflow, null, 2));
		const rejected = requestPassageOperation(retryRoot, { ...retryInput, expectedRevision: resolveAgentDirection(retryRoot, "ITEM-1").revision });
		expect(rejected).toMatchObject({ outcome: "rejected", reasonCode: "TRANSITION_REPETITION_LIMIT_REACHED" });
		const unchanged = JSON.parse(readFileSync(retryPath, "utf8"));
		expect(unchanged.items[0].stage).toBe("code");
		expect(unchanged.items[0].handoff).toBeUndefined();
		expect(readExecutionRuns(retryRoot).runs).toHaveLength(0);
	});

	it("records an explicit timeout wait-human result on the active Run atomically", () => {
		const { root, input, pinnedVersionId } = authorizedPassageFixture({}, {
			repetition: { mode: "timeout", timeoutMs: 100, timeoutResult: { type: "wait-human" } },
			reviewReturnPolicy: { mode: "finite", maxTraversals: 1 },
		});
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].repetitionState = {
			[JSON.stringify([pinnedVersionId, "code", "review"])]: { count: 1, firstTraversalAt: new Date(Date.now() - 1_000).toISOString() },
		};
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const now = new Date().toISOString();
		const runId = "run-timeout-wait-human";
		createExecutionRun(root, {
			id: runId, workspaceId: fixtureDir(root), itemId: "ITEM-1",
			binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" },
			authorization: { kind: "manual", actorId: "human:owner", referenceId: "fixture", grantedAt: now, revision: "sha256:fixture" },
			workflowVersionId: pinnedVersionId, workflowStageId: "code",
			cycle: { number: 1, startedAt: now, endedAt: null },
			lease: { expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatAt: null, ttlMinutes: 1 },
			revision: 1, directionRevision: "sha256:fixture", createdAt: now, updatedAt: now,
			result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running",
		});
		const before = resolveDirection(root, { runId, executorId: "codex" });
		const result = requestPassageOperation(root, { ...input, runId, expectedRevision: before.revision });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REPETITION_TIMEOUT_WAITING_HUMAN", nextDirection: { run: { id: runId, status: "waiting-human" } } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0]).toMatchObject({ stage: "code", handoff: { to: "human" } });
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ status: "waiting-human", lease: null, revision: 2 });
	});

	it("routes a timeout only through its separately declared destination", () => {
		const { root, input, pinnedVersionId } = authorizedPassageFixture({}, {
			repetition: { mode: "timeout", timeoutMs: 100, timeoutResult: { type: "transition", target: "done" } },
			reviewReturnPolicy: { mode: "finite", maxTraversals: 1 },
			timeoutExit: true,
		});
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].repetitionState = {
			[JSON.stringify([pinnedVersionId, "code", "review"])]: { count: 1, firstTraversalAt: new Date(Date.now() - 1_000).toISOString() },
		};
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const result = requestPassageOperation(root, { ...input, expectedRevision: resolveAgentDirection(root, "ITEM-1").revision });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED", nextDirection: { item: { stage: "done" } } });
	});

	it("allows any executor to claim the workflow role named by a handoff", async () => {
		const { root, input } = authorizedPassageFixture();
		const passage = requestPassageOperation(root, input);
		expect(passage).toMatchObject({ outcome: "accepted", nextDirection: { item: { stage: "review" } } });
		const claimRoot = fixture();
		configureHarness(claimRoot);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8"));
		expect(persisted.items[0].handoff).toMatchObject({ executorId: "codex", to: "reviewer" });
		expect(persisted.items[0].handoff).not.toHaveProperty("targetExecutorId");
		const claimWorkflowPath = join(fixtureDir(claimRoot), "workflow.json");
		const claimWorkflow = JSON.parse(readFileSync(claimWorkflowPath, "utf8"));
		claimWorkflow.items[0].handoff = {
			from: "implementer", to: "reviewer", summary: "Passage from codex to opencode.", evidence: ["tests passed"],
			timestamp: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
			executorId: "codex", targetExecutorId: "opencode",
		};
		writeFileSync(claimWorkflowPath, JSON.stringify(claimWorkflow, null, 2));
		const anotherRole = await claimOperation(claimRoot, {
			itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code",
			expectedRevision: resolveAgentDirection(claimRoot, "ITEM-1").revision, reason: "A different eligible stage role cannot consume the active handoff.",
		});
		expect(anotherRole).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_NOT_ALLOWED" });

		const destinationClaim = await claimOperation(claimRoot, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "opencode", capability: "review_code",
			expectedRevision: resolveAgentDirection(claimRoot, "ITEM-1").revision, reason: "Accept the configured role on an available executor.",
		});
		expect(destinationClaim).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED", nextDirection: { item: { claimExecutorId: "opencode" } } });

		const claimed = JSON.parse(readFileSync(claimWorkflowPath, "utf8"));
		claimed.items[0].claimedBy = undefined;
		claimed.items[0].claimExecutorId = undefined;
		claimed.items[0].claimExpiresAt = undefined;
		writeFileSync(claimWorkflowPath, JSON.stringify(claimed, null, 2));
		const sourceRetry = await claimOperation(claimRoot, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "codex", capability: "review_code",
			expectedRevision: resolveAgentDirection(claimRoot, "ITEM-1").revision, reason: "A different available executor can also claim the configured destination role.",
		});
		expect(sourceRetry).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED", nextDirection: { item: { claimExecutorId: "codex" } } });
		expect(JSON.parse(readFileSync(claimWorkflowPath, "utf8")).items[0].claimExecutorId).toBe("codex");
	});

	it("does not pin a destination identity; the winning claim records its executor", async () => {
		const { root, input } = authorizedPassageFixture({}, { destinationIdentityId: "reviewer-instance" });
		const passage = requestPassageOperation(root, input);
		expect(passage).toMatchObject({ outcome: "accepted", nextDirection: { item: { stage: "review" } } });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff).toMatchObject({ to: "reviewer" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff).not.toHaveProperty("targetIdentityId");

		const claim = await claimOperation(root, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "codex", capability: "review_code",
			expectedRevision: passage.nextDirection!.revision, reason: "Claim from an executor other than the legacy destination hint.",
		});
		expect(claim).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		expect(readExecutionRuns(root).runs[0].binding).toMatchObject({ actorId: "reviewer", roleId: "reviewer", identityId: "reviewer", executorId: "codex" });
	});

	it("allows a passage when the destination role has no pre-bound executor", () => {
		const { root, input } = authorizedPassageFixture({}, { includeDestination: false });

		expect(requestPassageOperation(root, input)).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0]).toMatchObject({ stage: "review", handoff: { to: "reviewer" } });
	});

	it("does not preselect an executor from the item-pinned workflow version", () => {
		const { root, input, workflowId, pinnedVersionId } = authorizedPassageFixture();
		const draft = createWorkflowDraft(root, workflowId, "human:owner");
		const latestContent = structuredClone(draft.content);
		latestContent.stages.find((stage) => stage.id === "review")!.preferredExecutor = "codex";
		updateWorkflowDraft(root, workflowId, { expectedRevision: draft.revision, actor: "human:owner", content: latestContent });
		publishSigned(root, workflowId, { expectedRevision: draft.revision + 1, actor: "human:owner", reason: "Change the active version executor preference." });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].workflowVersionId).toBe(pinnedVersionId);

		const passage = requestPassageOperation(root, input);
		expect(passage).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff).not.toHaveProperty("targetExecutorId");
	});

	it("enforces configured handoff actors and required capabilities", () => {
		const actorRestricted = authorizedPassageFixture({}, { operations: { handoff: { requiresClaim: true, allowedInStages: ["*"], allowedActors: ["reviewer"] } } });
		expect(requestPassageOperation(actorRestricted.root, actorRestricted.input)).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_NOT_ALLOWED" });
		const actorAllowed = authorizedPassageFixture({}, { operations: { handoff: { requiresClaim: true, allowedInStages: ["*"], allowedActors: ["human:operator"] } } });
		expect(requestPassageOperation(actorAllowed.root, { ...actorAllowed.input, actor: "human:operator" })).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });

		const capabilityRestricted = authorizedPassageFixture({}, { operations: { handoff: { requiresClaim: true, requiredCapability: "review_code", allowedInStages: ["*"], allowedActors: [] } } });
		expect(requestPassageOperation(capabilityRestricted.root, capabilityRestricted.input)).toMatchObject({ outcome: "rejected", reasonCode: "CAPABILITY_INVALID" });
	});

	it("allows an authenticated requester distinct from the claim holder when workflow policy permits it", () => {
		const { root, input } = authorizedPassageFixture();

		expect(requestPassageOperation(root, { ...input, actor: "human:operator" })).toMatchObject({
			outcome: "accepted",
			reasonCode: "PASSAGE_COMPLETED",
		});
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff.from).toBe("implementer");
	});

	it("blocks pending AC on an omitted or false edge policy and allows it only on an enabled edge", () => {
		for (const allowPending of [undefined, false, true] as const) {
			const { root, input } = authorizedPassageFixture({}, { allowPending });
			const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
			writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [x] **AC1**", "- [ ] **AC1**"));
			const result = requestPassageOperation(root, {
				...input,
				actor: "human:operator",
				expectedRevision: resolveAgentDirection(root, "ITEM-1").revision,
			});
			if (allowPending === true) {
				expect(result).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
			} else {
				expect(result).toMatchObject({ outcome: "rejected", reasonCode: "PENDING_ACCEPTANCE_CRITERIA" });
				expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].stage).toBe("code");
			}
		}
	});

	it("rejects a source claim capability that the current role does not have", () => {
		const { root, input } = authorizedPassageFixture({ capability: "security_scan" });

		expect(requestPassageOperation(root, input)).toMatchObject({
			outcome: "rejected",
			reasonCode: "CAPABILITY_INVALID",
		});
	});

	it("rejects a destination actor that is not assigned to the target stage", () => {
		const { root, input } = authorizedPassageFixture();

		expect(requestPassageOperation(root, { ...input, to: "implementer" })).toMatchObject({
			outcome: "rejected",
			reasonCode: "DESTINATION_ACTOR_NOT_ALLOWED",
		});
	});

	it("rejects a source Run whose binding does not match the authorized workflow actor", () => {
		const { root, input } = authorizedPassageFixture();
		const workflow = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
		const now = new Date().toISOString();
		const runId = "run-wrong-source-binding";
		createExecutionRun(root, {
			id: runId,
			workspaceId: fixtureDir(root),
			itemId: "ITEM-1",
			binding: { actorId: "reviewer", identityId: "reviewer", roleId: "reviewer", executorId: "codex" },
			authorization: { kind: "manual", actorId: "human:owner", referenceId: "fixture", grantedAt: now, revision: "sha256:fixture" },
			workflowVersionId: workflow.items[0].workflowVersionId,
			workflowStageId: "code",
			cycle: { number: 1, startedAt: now, endedAt: null },
			lease: null,
			revision: 1,
			directionRevision: "sha256:fixture",
			createdAt: now,
			updatedAt: now,
			result: null,
			handoffs: [],
			gateDecisions: [],
			evidence: [],
			status: "running",
		});
		const passageInput = { ...input, runId, expectedRevision: resolveDirection(root, { runId, executorId: "codex" }).revision };

		expect(requestPassageOperation(root, passageInput)).toMatchObject({
			outcome: "rejected",
			reasonCode: "RUN_BINDING_MISMATCH",
		});
	});

	it("routes transitions through the item's pinned version and its configured arbitrary edges", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, {
			name: "Arbitrary stages",
			actor: "human:owner",
			content: {
				name: "Arbitrary stages",
				initialStageId: "intake",
				stages: [
					{ id: "intake", order: 0, transitions: [{ target: "compile" }] },
					{ id: "compile", order: 1, transitions: [{ target: "publish" }, { target: "unconfigured" }] },
					{ id: "unconfigured", order: 2, transitions: [{ target: "publish" }] },
					{ id: "publish", order: 3, final: true },
				],
			},
		});
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Pin arbitrary workflow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].stage = "intake";
		workflow.items[0].spec = undefined;
		workflow.items[0].workflowVersionId = published.id;
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));

		const before = resolveAgentDirection(root, "ITEM-1");
		const blocked = await requestTransitionOperation(root, {
			itemId: "ITEM-1", targetStageId: "unconfigured", actor: "human:owner",
			expectedRevision: before.revision, reason: "Try an edge absent from the pinned version.",
		});
		expect(blocked).toMatchObject({ outcome: "rejected", reasonCode: "TRANSITION_NOT_CONFIGURED", recoveryActions: [expect.stringContaining("aresta configurada")] });

		const allowed = await requestTransitionOperation(root, {
			itemId: "ITEM-1", targetStageId: "compile", actor: "human:owner",
			expectedRevision: before.revision, reason: "Follow the configured non-default edge.", force: true,
		});
		expect(allowed).toMatchObject({ outcome: "accepted", reasonCode: "TRANSITION_COMPLETED", nextDirection: { item: { id: "ITEM-1", stage: "compile" } } });
	});

	it("commits stage, handoff, claim, Run, audit and idempotency as one passage", async () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const created = createWorkflowDefinition(root, { name: "Passage", actor: "human:owner", content: { name: "Passage", initialStageId: "code", stages: [{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] }, { id: "review", allow: ["reviewer"], transitions: [{ target: "done" }] }, { id: "done", allow: ["reviewer"], final: true }] } });
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish passage flow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, workflowVersionNumber: published.number, claimedBy: "implementer", claimExecutorId: "codex", claimCapability: "write_code", claimRevision: "sha256:claim", claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), claimTtlMinutes: 30 });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
		const now = new Date().toISOString();
		const run = { id: "run-passage", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-passage", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: { owner: "codex", expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatAt: null, ttlMinutes: 1 }, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const before = resolveDirection(root, { runId: run.id, executorId: "codex" });
		const input = { itemId: "ITEM-1", targetStageId: "review", to: "reviewer", actor: "implementer", executorId: "codex", runId: run.id, summary: "Ready for review", evidence: ["tests passed"], expectedRevision: before.revision, reason: "Implementation is complete.", idempotencyKey: "passage-once" };
		const passed = requestPassageOperation(root, input);
		expect(passed).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED", nextDirection: { item: { stage: "review" }, run: { id: run.id, status: "queued" } } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0]).toMatchObject({ stage: "review", handoff: { to: "reviewer" } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0]).not.toHaveProperty("claimedBy");
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ revision: 2, workflowStageId: "review", status: "queued", lease: null, binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, handoffs: [{ toActorId: "reviewer" }] });
		const replay = requestPassageOperation(root, input);
		expect(replay).toEqual(passed);
		const concurrentReplays = await Promise.all([input, input].map(async () => requestPassageOperation(root, input)));
		expect(concurrentReplays).toEqual([passed, passed]);
		const conflict = requestPassageOperation(root, { ...input, reason: "Reuse key with different input." });
		expect(conflict).toMatchObject({ outcome: "rejected", reasonCode: "IDEMPOTENCY_KEY_CONFLICT" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].stage).toBe("review");
		const audits = loadSessionLog(root).entries.filter((entry) => entry.details?.transactionId && entry.details?.reasonCode === "PASSAGE_COMPLETED");
		expect(audits).toHaveLength(1);
	});

	it("routes the legacy handoff surface through the same atomic passage contract", async () => {
		const { root, input } = authorizedPassageFixture();
		const { targetStageId: _targetStageId, ...handoffInput } = input;
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflowBefore = readFileSync(workflowPath, "utf8");
		setWorkspaceTransactionFailureInjectorForTests(() => { throw new Error("INJECTED_PRECOMMIT_FAILURE"); });
		let failed: Awaited<ReturnType<typeof requestHandoffOperation>>;
		try { failed = await requestHandoffOperation(root, handoffInput); }
		finally { setWorkspaceTransactionFailureInjectorForTests(undefined); }
		expect(failed!).toMatchObject({ outcome: "rejected", reasonCode: "PASSAGE_COMMIT_FAILED" });
		expect(readFileSync(workflowPath, "utf8")).toBe(workflowBefore);
		const outcome = await requestHandoffOperation(root, handoffInput);
		expect(outcome).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED", nextDirection: { item: { stage: "review" } } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0]).toMatchObject({ stage: "review", handoff: { from: "implementer", to: "reviewer" } });
		expect(loadSessionLog(root).entries.filter((entry) => entry.details?.reasonCode === "PASSAGE_COMPLETED")).toHaveLength(1);
	});

	it("resolves an MCP handoff actor from its unique executor-stage runtime binding", async () => {
		const { root, input } = authorizedPassageFixture();
		const { targetStageId: _targetStageId, ...handoffInput } = input;
		const outcome = await requestHandoffOperation(root, { ...handoffInput, actor: "mcp:unknown-client" });
		expect(outcome).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED", nextDirection: { item: { stage: "review" } } });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff).toMatchObject({ from: "implementer", to: "reviewer" });
	});

	it("checks revision before resolving a legacy handoff destination", async () => {
		const { root, input } = authorizedPassageFixture();
		const { targetStageId: _targetStageId, ...handoffInput } = input;
		const stale = await requestHandoffOperation(root, { ...handoffInput, to: "unknown-role", expectedRevision: "stale-revision" });
		expect(stale).toMatchObject({ outcome: "rejected", reasonCode: "DIRECTION_STALE" });
		const current = resolveAgentDirection(root, "ITEM-1").revision;
		const unresolved = await requestHandoffOperation(root, { ...handoffInput, to: "unknown-role", expectedRevision: current });
		expect(unresolved).toMatchObject({ outcome: "rejected", reasonCode: "PASSAGE_TARGET_UNRESOLVED" });
	});

	it("recovers and replays an accepted passage when interrupted after the commit marker", () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const created = createWorkflowDefinition(root, { name: "Passage recovery", actor: "human:owner", content: { name: "Passage recovery", initialStageId: "code", stages: [{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] }, { id: "review", allow: ["reviewer"], transitions: [{ target: "done" }] }, { id: "done", allow: ["reviewer"], final: true }] } });
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish recoverable passage." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, claimedBy: "implementer", claimExecutorId: "codex", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
		const now = new Date().toISOString();
		const run = { id: "run-recovery", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-recovery", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const before = resolveDirection(root, { runId: run.id, executorId: "codex" });
		const input = { itemId: "ITEM-1", targetStageId: "review", to: "reviewer", actor: "implementer", executorId: "codex", runId: run.id, summary: "Ready", evidence: ["passed"], expectedRevision: before.revision, reason: "Recover committed passage.", idempotencyKey: "passage-post-marker" };
		setWorkspaceTransactionFailureInjectorForTests((point) => { if (point === "after-commit-marker") throw new Error("INJECTED_AFTER_MARKER"); });
		let outcome: ReturnType<typeof requestPassageOperation>;
		try { outcome = requestPassageOperation(root, input); }
		finally { setWorkspaceTransactionFailureInjectorForTests(undefined); }
		expect(outcome!).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].stage).toBe("review");
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ revision: 2, workflowStageId: "review", status: "queued" });
		expect(requestPassageOperation(root, input)).toEqual(outcome);
		expect(loadSessionLog(root).entries.filter((entry) => entry.details?.reasonCode === "PASSAGE_COMPLETED")).toHaveLength(1);
	});

	it("leaves workflow, Run and audit untouched when a passage fails before commit", () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const created = createWorkflowDefinition(root, { name: "Passage", actor: "human:owner", content: { name: "Passage", initialStageId: "code", stages: [{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] }, { id: "review", allow: ["reviewer"], final: true }] } });
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish passage flow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, claimedBy: "implementer", claimExecutorId: "codex", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
		const now = new Date().toISOString();
		const run = { id: "run-failed-passage", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-passage", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const before = resolveDirection(root, { runId: run.id, executorId: "codex" });
		const workflowBefore = readFileSync(workflowPath, "utf8");
		const runsBefore = readFileSync(join(fixtureDir(root), "runtime", "runs.json"), "utf8");
		const auditCount = loadSessionLog(root).entries.length;
		setWorkspaceTransactionFailureInjectorForTests(() => { throw new Error("INJECTED_PRECOMMIT_FAILURE"); });
		let outcome: ReturnType<typeof requestPassageOperation>;
		const input = { itemId: "ITEM-1", targetStageId: "review", to: "reviewer", actor: "implementer", executorId: "codex", runId: run.id, summary: "Ready", evidence: ["tests passed"], expectedRevision: before.revision, reason: "Fail before commit.", idempotencyKey: "passage-retry" };
		try { outcome = requestPassageOperation(root, input); }
		finally { setWorkspaceTransactionFailureInjectorForTests(undefined); }
		expect(outcome!).toMatchObject({ outcome: "rejected", reasonCode: "PASSAGE_COMMIT_FAILED" });
		expect(readFileSync(workflowPath, "utf8")).toBe(workflowBefore);
		expect(readFileSync(join(fixtureDir(root), "runtime", "runs.json"), "utf8")).toBe(runsBefore);
		expect(loadSessionLog(root).entries).toHaveLength(auditCount);
		expect(requestPassageOperation(root, input)).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
	});

	it("rejects a stale Run-store CAS before projecting the workflow change", () => {
		const root = fixture();
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflowBefore = readFileSync(workflowPath, "utf8");
		const dataRoot = getLetraDir(root);
		const runsPath = join(dataRoot, "runtime", "runs.json");
		const now = new Date().toISOString();
		createExecutionRun(root, { id: "run-cas", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual", actorId: "human:owner", referenceId: "grant-cas", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: "v1", workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" });
		const staleRuns = readFileSync(runsPath, "utf8");
		updateExecutionRun(root, "run-cas", 1, (run) => ({ ...run, revision: 2, updatedAt: new Date().toISOString() }));
		const workflow = JSON.parse(workflowBefore);
		workflow.items[0].stage = "review";
		const sha = (value: string) => createHash("sha256").update(value).digest("hex");
		expect(() => commitWorkspaceTransaction(root, { transactionId: randomUUID(), writes: [{ path: workflowPath, expectedHash: sha(workflowBefore), contents: JSON.stringify(workflow, null, 2) }, { path: runsPath, expectedHash: sha(staleRuns), contents: staleRuns }], validate: () => undefined })).toThrow("WORKSPACE_TRANSACTION_CAS_CONFLICT");
		expect(readFileSync(workflowPath, "utf8")).toBe(workflowBefore);
	});

	it("ITEM-126 AC1: prevê a migração sem gravar estado ou auditoria", () => {
		const root = fixture();
		const actor = "human:owner";
		const definition = createWorkflowDefinition(root, {
			name: "Migração",
			actor,
			content: { name: "Migração", initialStageId: "code", stages: [
				{ id: "code", transitions: [{ target: "review" }] },
				{ id: "review", transitions: [{ target: "done" }] },
				{ id: "done", final: true },
			] },
		});
		const v1 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
		const store = operationalStore(root);
		store.apply({ transactionId: "pin-item", decide: (current) => {
			const workflow = current.workflow!;
			return { workflow: { ...workflow, items: workflow.items.map((item) => ({
				...item, workflowVersionId: v1.id, workflowVersionNumber: 1,
			})) }, result: undefined };
		} });
		const before = store.read();
		const preview = migrateItemsOperation(root, {
			fromStage: "code",
			map: ["code=review"],
			reason: "Reabrir a triagem",
		});
		expect(preview).toMatchObject({
			outcome: "preview",
			items: [{ itemId: "ITEM-1", fromStageId: "code", toStageId: "review", releasedClaim: null, closedRuns: [] }],
		});
		expect(operationalStore(root).read()).toEqual(before);
		expect(migrateItemsOperation(root, {
			fromStage: "code",
			map: ["code=review"],
			reason: "Reabrir a triagem",
		})).toEqual(preview);
	});

	it.each([["code", "review"], ["draft", "editing"]])(
		"ITEM-126 AC2: aplica e audita o lote de %s para %s em uma transação",
		(fromStage, toStage) => {
			const root = fixture();
			const actor = "human:owner";
			const definition = createWorkflowDefinition(root, {
				name: "Migração",
				actor,
				content: { name: "Migração", initialStageId: fromStage, stages: [
						{ id: fromStage, transitions: [{ target: toStage }] },
						{ id: toStage, transitions: [{ target: "done" }] },
						{ id: "done", final: true },
				] },
			});
			const v1 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
			const store = operationalStore(root);
			store.apply({ transactionId: "pin-item", decide: (current) => {
				const workflow = current.workflow!;
				return { workflow: { ...workflow, items: [...workflow.items, { ...workflow.items[0], id: "ITEM-2" }].map((item) => ({
						...item, stage: fromStage, workflowVersionId: v1.id, workflowVersionNumber: 1, claimedBy: "implementer",
					handoff: { from: "planner", to: "implementer", summary: "Revisar", evidence: [], timestamp: item.createdAt, expiresAt: item.createdAt },
				})) }, result: undefined };
			} });
			createWorkflowDraft(root, definition.definition.id, actor, 1);
			const v2 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v2" });
			const now = new Date().toISOString();
			createExecutionRun(root, {
				id: "run-item-migration", workspaceId: fixtureDir(root), itemId: "ITEM-1",
				binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" },
				authorization: { kind: "manual", actorId: actor, referenceId: "grant", grantedAt: now, revision: "sha256:grant" },
				workflowVersionId: v1.id, workflowStageId: fromStage, cycle: { number: 1, startedAt: now, endedAt: null },
				lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now,
				result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running",
			});
			const input = { fromStage, map: [`${fromStage}=${toStage}`], toVersion: v2.id, reason: "Reorganizar o fluxo" };
			const preview = migrateItemsOperation(root, input);
			expect(preview.outcome).toBe("preview");
			if (preview.outcome !== "preview") throw new Error("Prévia recusada");
			const apply = { ...input, apply: true, actor, expectedRevision: preview.revision };
			const proof = signLocalOperation(root, actor, "items.migrate", migrationItemsSignedDetails(apply));
			const before = store.read();
			const beforeAudit = loadSessionLog(root);
			setWorkspaceTransactionFailureInjectorForTests(() => { throw new Error("Falha antes do commit"); });
			try {
				expect(migrateItemsOperation(root, { ...apply, proof })).toMatchObject({ outcome: "rejected" });
			} finally {
				setWorkspaceTransactionFailureInjectorForTests(undefined);
			}
			expect(store.read()).toEqual(before);
			expect(loadSessionLog(root)).toEqual(beforeAudit);
			const retryProof = signLocalOperation(root, actor, "items.migrate", migrationItemsSignedDetails(apply));
			const output = migrateItemsOperation(root, { ...apply, proof: retryProof });
			expect(output).toMatchObject({ outcome: "accepted", reasonCode: "ITEMS_MIGRATED" });
			const state = store.read();
			expect(state.workflow?.items[0]).toMatchObject({
				stage: toStage, workflowVersionId: v2.id, workflowVersionNumber: 2, spec: "controlled-operation",
				workflowMigrationHistory: [{ fromStageId: fromStage, toStageId: toStage, actorId: actor, reason: input.reason }],
			});
			expect(state.workflow?.items[0].claimedBy).toBeUndefined();
			expect(state.workflow?.items[0].handoff).toBeUndefined();
			expect(state.runs[0]).toMatchObject({
				status: "completed", workflowVersionId: v1.id, workflowStageId: fromStage, result: { summary: input.reason },
			});
			const audit = loadSessionLog(root).entries.filter((entry) => entry.details?.reasonCode === "ITEMS_MIGRATED");
			expect(state.workflow?.items.map((item) => item.stage)).toEqual([toStage, toStage]);
			expect(audit).toHaveLength(2);
			expect(new Set(audit.map((entry) => entry.details?.batchId))).toEqual(
				new Set([state.workflow?.items[0].workflowMigrationHistory?.[0].batchId]),
			);
		},
	);

	it("ITEM-126 AC3: lista todos os itens inválidos e recusa uma prévia desatualizada", () => {
		const root = fixture();
		const actor = "human:owner";
		const definition = createWorkflowDefinition(root, {
			name: "Migração", actor,
			content: { name: "Migração", initialStageId: "code", stages: [
				{ id: "code", transitions: [{ target: "review" }] },
				{ id: "review", transitions: [{ target: "done" }] },
				{ id: "done", final: true },
			] },
		});
		const v1 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
		const store = operationalStore(root);
		store.apply({ decide: ({ workflow }) => ({ result: undefined, workflow: {
			...workflow!, items: [1, 2, 3].map((number) => ({
				...workflow!.items[0], id: `ITEM-${number}`, stage: number === 3 ? "removed" : "code",
				workflowVersionId: v1.id, workflowVersionNumber: 1,
			})),
		} }) });
		const before = store.read();
		const input = { itemId: ["ITEM-1", "ITEM-2", "ITEM-3"], map: ["code=done"], reason: "Corrigir estágios" };
		expect(migrateItemsOperation(root, input)).toMatchObject({
			outcome: "rejected", issues: [{ itemId: "ITEM-1" }, { itemId: "ITEM-2" }, { itemId: "ITEM-3" }],
		});
		expect(store.read()).toEqual(before);
		const valid = { ...input, map: ["code=review", "removed=review"] };
		const preview = migrateItemsOperation(root, valid);
		if (preview.outcome !== "preview") throw new Error("Prévia recusada");
		const apply = { ...valid, apply: true, actor, expectedRevision: preview.revision };
		const proof = signLocalOperation(root, actor, "items.migrate", migrationItemsSignedDetails(apply));
		store.apply({ decide: ({ workflow }) => ({ result: undefined, workflow: {
			...workflow!, items: workflow!.items.map((item) => ({ ...item, claimedBy: "implementer" })),
		} }) });
		const changed = store.read();
		expect(migrateItemsOperation(root, { ...apply, proof })).toMatchObject({
			outcome: "rejected", reasonCode: "DIRECTION_STALE",
			issues: [{ itemId: "ITEM-1" }, { itemId: "ITEM-2" }, { itemId: "ITEM-3" }],
		});
		expect(store.read()).toEqual(changed);
	});

	it("ITEM-126 AC4: o agente recebe o comando de aplicação para o humano", () => {
		const root = fixture();
		const result = migrateItemsOperation(root, {
			fromStage: "code", map: ["code=review"], reason: "Reorganizar",
			apply: true, expectedRevision: "sha256:previa", actor: "mcp:codex",
		});
		expect(result).toMatchObject({
			outcome: "rejected", humanRequired: true, reasonCode: "SIGNED_OPERATION_REQUIRED",
			recoveryActions: [expect.stringContaining("letra operation migrate-items")],
		});
	});

	it("ITEM-126 AC5: volta de code para backlog no flow-main v2 sem informar versão", async () => {
		const root = fixture();
		const actor = "human:owner";
		const store = operationalStore(root);
		store.apply({ decide: ({ workflow }) => ({ result: undefined, workflow: {
			...workflow!, template: "flow-main", harnessVersion: "v0.2.0",
		} }) });
		const template = prepareInitialWorkflowVersion(root);
		if (template.status !== "ready") throw new Error("Template flow-main indisponível");
		const definition = createWorkflowDefinition(root, { name: "flow-main", actor, content: template.content });
		publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
		createWorkflowDraft(root, definition.definition.id, actor, 1);
		const v2 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v2" });
		expect(v2.content.stages.find((stage) => stage.id === "code")?.transitions?.map((edge) => edge.target)).not.toContain("backlog");
		store.apply({ decide: ({ workflow }) => ({ result: undefined, workflow: {
			...workflow!, items: workflow!.items.map((item) => ({
				...item, workflowVersionId: v2.id, workflowVersionNumber: 2,
			})),
		} }) });
		const args = ["migrate-items", "--from-stage", "code", "--map", "code=backlog", "--reason", "Reabrir triagem"];
		const cwd = process.cwd();
		let output = "";
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			output += String(chunk);
			return true;
		});
		const originalExitCode = process.exitCode;
		setHumanPresenceConfirmerForTests(async () => null);
		try {
			process.chdir(root);
			await operationCommand().parseAsync(args, { from: "user" });
			const preview = JSON.parse(output);
			expect(preview).toMatchObject({ outcome: "preview", items: [{ toWorkflowVersionId: v2.id }] });
			output = "";
			await operationCommand().parseAsync([...args, "--apply", "--expected-revision", preview.revision], { from: "user" });
			expect(JSON.parse(output)).toMatchObject({ outcome: "accepted" });
		} finally {
			process.chdir(cwd);
			process.exitCode = originalExitCode;
			stdout.mockRestore();
		}
		expect(store.read().workflow?.items[0]).toMatchObject({ stage: "backlog", workflowVersionId: v2.id, workflowVersionNumber: 2 });
	});

	it("ITEM-126 AC6: direção e board exibem migração e estágio ausente da versão fixada", () => {
		const root = fixture();
		const actor = "human:owner";
		const { definition } = createWorkflowDefinition(root, {
			name: "Migração", actor, content: { name: "Migração", initialStageId: "code", stages: [
				{ id: "code", transitions: [{ target: "done" }] }, { id: "done", final: true },
			] },
		});
		const version = publishSigned(root, definition.id, { expectedRevision: 1, actor, reason: "v1" });
		const migration = {
			batchId: "lote", fromStageId: "code", toStageId: "review", fromWorkflowVersionId: version.id,
			toWorkflowVersionId: version.id, actorId: actor, reason: "Reorganizar", migratedAt: "2026-12-16T12:00:00Z",
		};
		operationalStore(root).apply({ decide: ({ workflow }) => ({ result: undefined, workflow: {
			...workflow!, items: workflow!.items.map((item) => ({
				...item, stage: "review", workflowVersionId: version.id, workflowVersionNumber: 1,
				workflowMigrationHistory: [migration],
			})),
		} }) });
		expect(resolveDirection(root, { itemId: "ITEM-1" })).toMatchObject({
			item: { lastMigration: migration },
			warnings: expect.arrayContaining([expect.objectContaining({
				code: "ITEM_STAGE_NOT_IN_VERSION",
				message: expect.stringContaining("letra operation migrate-items"),
			})]),
		});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			flowBoard(root);
			expect(log).toHaveBeenCalledWith(expect.stringContaining("Sem coluna"));
			expect(log).toHaveBeenCalledWith(expect.stringContaining("code → review"));
		} finally {
			log.mockRestore();
		}
	});

	it("migrates only the authorized Run to a validated published workflow version and audits it", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-domain-migration-"));
		useWorkspaceFixture(root);
		roots.push(root);
		mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "identity", "local.json"), JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "test", createdAt: new Date().toISOString() }));
		mkdirSync(join(fixtureDir(root), "specs", "controlled-operation"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify({ version: "1.0", name: "Test", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: [{ id: "code", name: "Code", order: 0 }], items: [{ id: "ITEM-1", description: "Migration", stage: "code", spec: "controlled-operation", createdAt: new Date().toISOString() }], tools: [] }));
		writeFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "# Spec\n- [ ] **AC1**: migration test\n");
		const actor = "human:owner";
		const definition = createWorkflowDefinition(root, { name: "Migration", actor, content: { name: "Migration", initialStageId: "code", stages: [{ id: "code", transitions: [{ target: "review" }] }, { id: "review", final: true }] } });
		const v1 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
		const draft = JSON.parse(JSON.stringify(v1.content));
		// Publish a second immutable version with the same stage contract.
		createWorkflowDraft(root, definition.definition.id, actor, 1);
		updateWorkflowDraft(root, definition.definition.id, { expectedRevision: 1, actor, content: draft });
		const v2 = publishSigned(root, definition.definition.id, { expectedRevision: 2, actor, reason: "v2" });
		const now = new Date().toISOString();
		const run = { id: "run-migrate", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "agent:test", identityId: "test", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-1", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: v1.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		// The public Run query (`letra direction --run`) is the revision operations compare (ITEM-39).
		const before = resolveDirection(root, { runId: run.id });
		const details = { runId: run.id, toWorkflowVersionId: v2.id, toStageId: "review", expectedRunRevision: 1, expectedDirectionRevision: before.revision, reason: "Move this run after schema validation." };
		const proof = signLocalOperation(root, actor, "run.workflow.migrate", details);
		const migrated = migrateRunWorkflowOperation(root, { ...details, expectedRevision: before.revision, actor, proof });
		expect(migrated, migrated.reason).toMatchObject({ outcome: "accepted", reasonCode: "RUN_WORKFLOW_MIGRATED" });
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ workflowVersionId: v2.id, workflowStageId: "review", revision: 2, workflowMigrationHistory: [{ fromWorkflowVersionId: v1.id, toWorkflowVersionId: v2.id, fromStageId: "code", toStageId: "review", actorId: actor }] });
		expect(loadSessionLog(root).entries.some((entry) => entry.details?.reasonCode === "RUN_WORKFLOW_MIGRATED" && entry.details?.runId === run.id)).toBe(true);
	});

	it("rejects a stale Run revision and a draft target before writing", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-domain-migration-"));
		useWorkspaceFixture(root);
		roots.push(root);
		mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "identity", "local.json"), JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "test", createdAt: new Date().toISOString() }));
		mkdirSync(join(fixtureDir(root), "specs", "controlled-operation"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify({ version: "1.0", name: "Test", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: [{ id: "code", name: "Code", order: 0 }], items: [{ id: "ITEM-1", description: "Migration", stage: "code", spec: "controlled-operation", createdAt: new Date().toISOString() }], tools: [] }));
		writeFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "# Spec\n- [ ] **AC1**: migration test\n");
		const actor = "human:owner";
		const definition = createWorkflowDefinition(root, { name: "Migration", actor, content: { name: "Migration", initialStageId: "code", stages: [{ id: "code", final: true }] } });
		const v1 = publishSigned(root, definition.definition.id, { expectedRevision: 1, actor, reason: "v1" });
		createWorkflowDraft(root, definition.definition.id, actor, 1);
		const now = new Date().toISOString();
		const run = { id: "run-stale", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "agent:test", identityId: "test", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: actor, referenceId: "grant-1", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: v1.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		// The public Run query (`letra direction --run`) is the revision operations compare (ITEM-39).
		const before = resolveDirection(root, { runId: run.id });
		const details = { runId: run.id, toWorkflowVersionId: definition.draft.id, toStageId: "code", expectedRunRevision: 2, expectedDirectionRevision: before.revision, reason: "Reject draft target." };
		const proof = signLocalOperation(root, actor, "run.workflow.migrate", details);
		const rejected = migrateRunWorkflowOperation(root, { ...details, expectedRevision: before.revision, actor, proof });
		expect(rejected).toMatchObject({ outcome: "rejected", reasonCode: "RUN_REVISION_CONFLICT" });
		expect(readExecutionRuns(root).runs[0]).toEqual(run);
	});

	it("rejects an unsigned Run migration without changing the canonical Run store", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-domain-migration-"));
		useWorkspaceFixture(root);
		roots.push(root);
		writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify({ version: "1.0", name: "Test", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: [{ id: "code", name: "Code", order: 0 }], items: [{ id: "ITEM-1", description: "Migration", stage: "code", spec: "controlled-operation", createdAt: new Date().toISOString() }], tools: [] }));
		mkdirSync(join(fixtureDir(root), "specs", "controlled-operation"), { recursive: true });
		writeFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "# Spec\n- [ ] **AC1**: migration test\n");
		const now = new Date().toISOString();
		const run = { id: "run-unsigned", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "agent:test", identityId: "test", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-1", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: "missing-v1", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const before = resolveAgentDirection(root, "ITEM-1");
		const output = migrateRunWorkflowOperation(root, { runId: run.id, toWorkflowVersionId: "missing-v2", toStageId: "review", expectedRunRevision: 1, expectedRevision: before.revision, reason: "unauthorized", actor: "human:owner" });
		expect(output).toMatchObject({ outcome: "rejected", reasonCode: "SIGNED_OPERATION_REQUIRED" });
		expect(readExecutionRuns(root).runs[0]).toEqual(run);
	});

	it("authorizes security_review by arbitrary configured stage rather than role name", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.stages[0] = { id: "nebula", name: "Nebula", order: 0, zone: "doing" };
		workflow.items[0].stage = "nebula";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(flowPath, readFileSync(flowPath, "utf8").replace("defaultPolicy: default", "defaultPolicy: default\noperations:\n  security_review:\n    requires_claim: true\n    allowed_in_stages:\n      - nebula").replace("id: code", "id: nebula"));
		const before = resolveAgentDirection(root, "ITEM-1");
		const allowedStage = await runSecurityReviewOperation(root, { itemId: "ITEM-1", executorId: "scanner", actor: "sentinel", expectedRevision: before.revision, reason: "Configured scan." });
		expect(allowedStage.reasonCode).toBe("CLAIM_REQUIRED");
		writeFileSync(flowPath, readFileSync(flowPath, "utf8").replace("      - nebula", "      - other").replace("agents: [\"implementer\"]", "agents: [\"security\"]"));
		const deniedRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const denied = await runSecurityReviewOperation(root, { itemId: "ITEM-1", executorId: "scanner", actor: "security", expectedRevision: deniedRevision, reason: "Role name must not authorize." });
		expect(denied).toMatchObject({ outcome: "rejected", reasonCode: "SECURITY_STAGE_REQUIRED" });
	});

	it("AC6: audit, result and idempotency store keep a summary of the security review; the report stays in its file", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.stages[0] = { id: "nebula", name: "Nebula", order: 0, zone: "doing" };
		workflow.items[0].stage = "nebula";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(flowPath, readFileSync(flowPath, "utf8").replace("defaultPolicy: default", "defaultPolicy: default\noperations:\n  security_review:\n    requires_claim: false\n    allowed_in_stages:\n      - nebula").replace("id: code", "id: nebula"));
		const before = resolveAgentDirection(root, "ITEM-1");
		const input = { itemId: "ITEM-1", executorId: "scanner", actor: "sentinel", expectedRevision: before.revision, reason: "Scan with a summary.", idempotencyKey: "review-summary-1" };
		const first = await runSecurityReviewOperation(root, input);
		expect(first.reasonCode).toBe("SECURITY_BASELINE_INVALID");
		const stored = JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
		expect(stored).not.toHaveProperty("securityReview");
		const reportText = readFileSync(join(fixtureDir(root), stored.securityReviewRef.path), "utf8");
		expect(snapshotSha256(reportText)).toBe(stored.securityReviewRef.sha256);
		const report = JSON.parse(reportText);
		const summary = { decision: report.decision, reasonCode: report.reasonCode, findings: report.findings.length, blockingFindings: report.blockingFindings.length, generatedAt: report.generatedAt, reference: { path: stored.securityReviewRef.path, sha256: stored.securityReviewRef.sha256, reportFingerprint: report.reportFingerprint } };
		expect(first.securitySummary).toEqual(summary);

		// Audit log: the summary, not the report.
		const entry = loadSessionLog(root).entries.find((candidate) => candidate.action === "agent_execution_event" && candidate.itemId === "ITEM-1");
		expect(entry?.details).toMatchObject({ securitySummary: summary });
		expect(entry?.details).not.toHaveProperty("securityReview");

		// Idempotency store: the summary, not the report.
		const stores = readdirSync(join(fixtureDir(root), "operations")).map((name) => readFileSync(join(fixtureDir(root), "operations", name), "utf8")).join("\n");
		expect(stores).toContain("review-summary-1");
		expect(stores).toContain(summary.reference.sha256);
		expect(stores).not.toContain("scannerEvidence");
		expect(stores).not.toContain("globalFindings");

		// Replay returns the same summary.
		const replay = await runSecurityReviewOperation(root, input);
		expect(replay.securitySummary).toEqual(summary);
		expect(replay.auditId).toBe(first.auditId);
		expect(replay).not.toHaveProperty("securityReview");
	});

	it("runs the claim's security_review hook against the revision the claim produced", async () => {
		const root = fixture();
		configureHarness(root);
		writeFileSync(join(fixtureDir(root), "harness", "v0.2.0", "roles", "security.yaml"), "id: security\nlabel: Security\nallowedStages:\n  - security\ncapabilities:\n  - security_scan\n");
		const created = createWorkflowDefinition(root, {
			name: "Security hook",
			actor: "human:owner",
			content: {
				name: "Security hook",
				initialStageId: "security",
				operations: { security_review: { requiredCapability: "security_scan", requiresClaim: true, allowedInStages: ["security"], allowedActors: [] } },
				stages: [
					{ id: "security", allow: ["security"], hooks: { on_enter: [{ action: "security_review", auto: true, requiresClaim: true }] }, transitions: [{ target: "done" }] },
					{ id: "done", final: true },
				],
			},
		});
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish security hook flow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { stage: "security", workflowVersionId: published.id, workflowVersionNumber: published.number });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		seedBaseline(root, "ITEM-1");
		const before = resolveDirection(root, { itemId: "ITEM-1" });
		const claimed = await claimOperation(root, {
			itemId: "ITEM-1", actor: "security", executorId: "scanner", capability: "security_scan",
			expectedRevision: before.revision, reason: "Claim triggers the security_review hook.",
		});
		expect([claimed.reasonCode, claimed.reason]).not.toContain("DIRECTION_STALE");
		// The hook ran its scan (the fixture is not a git checkout, so its baseline is partial).
		expect(claimed.reason).toBe("Hook automático on_enter: security_review");
	});

	it("permits rework without creating ACs when create_ac is false", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].stage = "review";
		workflow.items[0].claimedBy = "reviewer";
		workflow.items[0].claimExecutorId = "codex";
		workflow.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(flowPath, readFileSync(flowPath, "utf8").replace("create_ac: true", "create_ac: false"));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		const original = readFileSync(specPath, "utf8");
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await requestReworkOperation(root, { itemId: "ITEM-1", actor: "reviewer", executorId: "codex", expectedRevision: before.revision, reason: "Configured correction.", acceptanceCriteria: [] });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED", nextDirection: { item: { stage: "code" } } });
		expect(readFileSync(specPath, "utf8")).toBe(original);
	});

	it("records the rework on the item and shows it in the next direction (ITEM-78)", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].stage = "review";
		workflow.items[0].claimedBy = "reviewer";
		workflow.items[0].claimExecutorId = "codex";
		workflow.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		expect(before.item && "rework" in before.item).toBe(false);
		const result = await requestReworkOperation(root, { itemId: "ITEM-1", actor: "reviewer", executorId: "codex", expectedRevision: before.revision, reason: "Cobrir o caso vazio.", acceptanceCriteria: [{ description: "Cobre o caso vazio" }] });
		expect(result.outcome).toBe("accepted");
		const stored = JSON.parse(readFileSync(workflowPath, "utf8"));
		expect(stored.items[0].reworkHistory).toEqual([
			expect.objectContaining({ from: "review", to: "code", reason: "Cobrir o caso vazio.", actor: "reviewer" }),
		]);
		expect(result.nextDirection.item?.rework).toEqual([
			expect.objectContaining({ from: "review", to: "code", reason: "Cobrir o caso vazio." }),
		]);
	});
	it("enforces auto and requires_claim semantics for on_enter hooks", async () => {
		for (const hookConfig of ["auto: false", "auto: true\n          requires_claim: true"]) {
			const root = fixture();
			configureHarness(root);
			const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
			writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
			const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
			writeFileSync(flowPath, readFileSync(flowPath, "utf8").replace("    rework:\n      target: code", `    hooks:\n      on_enter:\n        - action: capture_baseline\n          ${hookConfig}\n    rework:\n      target: code`));
			const before = resolveAgentDirection(root, "ITEM-1");
			const result = await requestTransitionOperation(root, { itemId: "ITEM-1", targetStageId: "review", actor: "human:owner", expectedRevision: before.revision, reason: "Exercise hook policy.", force: true });
			expect(result.outcome).toBe("accepted");
			const stored = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
			expect(stored.items[0].securityBaselineRef).toBeUndefined();
			expect(existsSync(join(fixtureDir(root), baselineSnapshotPath("ITEM-1")))).toBe(false);
		}
	});
	it("activates a backlog item through the canonical human operation and creates the first handoff", async () => {
		const root = fixture();
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.stages = [{ id: "backlog", name: "Backlog", order: 0, zone: "todo" }, { id: "design", name: "Design", order: 1, zone: "doing" }];
		workflow.items[0].stage = "backlog";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const harness = join(fixtureDir(root), "harness", "v0.2.0");
		mkdirSync(join(harness, "flows"), { recursive: true });
		mkdirSync(join(harness, "roles"), { recursive: true });
		mkdirSync(join(harness, "gates"), { recursive: true });
		writeFileSync(join(harness, "flows", "controlled-flow.yaml"), "id: controlled-flow\nversion: 1\nname: Controlled\ndescription: test\ndefaultPolicy: default\nstages:\n  - id: backlog\n    name: Backlog\n    order: 0\n    description: queued\n    agents: []\n    gate: null\n  - id: design\n    name: Design\n    order: 1\n    description: define\n    agents:\n      - analyst\n    gate: null\n");
		writeFileSync(join(harness, "roles", "analyst.yaml"), "id: analyst\nlabel: Analyst\ndescription: test\nallowedStages:\n  - design\ncapabilities:\n  - write_spec\n");
		workflow.template = "controlled-flow"; workflow.harnessVersion = "v0.2.0";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await activateWorkOperation(root, { itemId: "ITEM-1", actor: "human:owner", expectedRevision: before.revision, reason: "Prioridade confirmada." });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "WORK_ACTIVATED" });
		const stored = JSON.parse(readFileSync(workflowPath, "utf-8"));
		expect(stored.items[0]).toMatchObject({ stage: "design", handoff: { from: "human:owner", to: "analyst" } });
	});

	it("rejects stale revisions and missing regression evidence without changing the spec", () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		const original = readFileSync(specPath, "utf-8");

		const stale = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: "sha256:stale",
			evidence: ["61 focused tests passed"],
			reason: "Implementation completed.",
			actor: "agent:test",
		});
		const withoutEvidence = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: before.revision,
			evidence: [],
			reason: "Implementation completed.",
			actor: "agent:test",
		});

		expect(stale).toMatchObject({
			outcome: "rejected",
			reasonCode: "DIRECTION_STALE",
			beforeRevision: before.revision,
			afterRevision: before.revision,
		});
		expect(withoutEvidence).toMatchObject({
			outcome: "rejected",
			reasonCode: "REGRESSION_EVIDENCE_REQUIRED",
		});
		expect(stale.auditId).toMatch(/^log-/);
		expect(withoutEvidence.auditId).toMatch(/^log-/);
		expect(readFileSync(specPath, "utf-8")).toBe(original);
	});

	it("rejects AC mutation without an explicit item target and leaves the spec unchanged", () => {
		const root = fixture();
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		const original = readFileSync(specPath, "utf-8");
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = completeAcOperation(root, {
			acId: "AC1",
			expectedRevision: before.revision,
			evidence: ["Regression test passed"],
			reason: "Must reject implicit target.",
			actor: "agent:test",
		} as never);

		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ITEM_TARGET_REQUIRED" });
		expect(readFileSync(specPath, "utf-8")).toBe(original);
	});

	it("completes only the current AC and returns the new canonical revision", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: before.revision, reason: "Claim para teste." });
		expect(claim.outcome).toBe("accepted");

		const result = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: claim.afterRevision,
			evidence: ["Targeted tests: 12 passed", "Typecheck passed"],
			reason: "Acceptance criterion verified.",
			actor: "agent:test",
		});

		expect(result).toMatchObject({
			outcome: "accepted",
			beforeRevision: claim.afterRevision,
			reasonCode: "AC_COMPLETED",
		});
		expect(result.afterRevision).not.toBe(before.revision);
		expect(result.nextDirection.pendingAC).toBeNull();
		expect(loadSessionLog(root).entries.at(-1)).toMatchObject({
			id: result.auditId,
			action: "agent_ac_completion_requested",
			acId: "AC1",
			details: expect.objectContaining({
				outcome: "accepted",
				evidence: ["Targeted tests: 12 passed", "Typecheck passed"],
			}),
		});
	});

	it("completes an AC using the selected Run revision and resolves MCP actor to its stage role", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, { name: "AC Run", actor: "human:owner", content: { name: "AC Run", initialStageId: "code", stages: [{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] }, { id: "review", allow: ["reviewer"], final: true }] } });
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish AC Run flow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, claimedBy: "implementer", claimExecutorId: "codex", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		writeFileSync(join(fixtureDir(root), "agents.json"), JSON.stringify({ version: "1", updatedAt: new Date().toISOString(), agents: [], runtimeBindings: [{ version: "1", id: "binding-implementer-codex", identityId: "implementer", roleId: "implementer", executorId: "codex", capabilities: ["write_code"], stageIds: ["code"], availability: "online-required", harnessVersion: "v0.2.0" }] }));
		const now = new Date().toISOString();
		const run = { id: "run-complete-ac", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-complete-ac", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const direction = resolveDirection(root, { runId: run.id, executorId: "codex" });
		const completed = completeAcOperation(root, { itemId: "ITEM-1", acId: "AC1", runId: run.id, executorId: "codex", expectedRevision: direction.revision, evidence: ["selected Run completion regression"], reason: "Complete the assigned criterion.", actor: "mcp:codex" });
		expect(completed).toMatchObject({ outcome: "accepted", reasonCode: "AC_COMPLETED", beforeRevision: direction.revision });
	});

	it("completes a gap criterion stored only in acceptance.md", async () => {
		const root = fixture();
		const specDir = join(fixtureDir(root), "specs", "controlled-operation");
		const specPath = join(specDir, "spec.md");
		const acceptancePath = join(specDir, "acceptance.md");
		writeFileSync(specPath, "# Spec\n- [x] **AC1**: original work\n");
		writeFileSync(acceptancePath, "# Acceptance\n- [ ] **AC-gap-2.1**: local identity registry\n");
		const before = resolveAgentDirection(root, "ITEM-1");
		expect(before.pendingAC?.id).toBe("AC-gap-2.1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: before.revision, reason: "Claim for gap." });
		expect(claim.outcome).toBe("accepted");
		const result = completeAcOperation(root, { itemId: "ITEM-1", acId: "AC-gap-2.1", expectedRevision: claim.afterRevision, evidence: ["Identity registry test passed"], reason: "Gap verified.", actor: "agent:test", executorId: "test" });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "AC_COMPLETED", nextDirection: { pendingAC: null } });
		expect(readFileSync(specPath, "utf8")).toContain("[x] **AC1**");
		expect(readFileSync(acceptancePath, "utf8")).toContain("[x] **AC-gap-2.1**");
	});

	it("makes claim and execution audit queryable by Run with revision and cycle", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, {
			name: "Audit Run workflow",
			actor: "human:owner",
			content: { name: "Audit Run workflow", initialStageId: "code", stages: [{ id: "code", transitions: [{ target: "review" }] }, { id: "review", final: true }] },
		});
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Pin workflow for audit test." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].workflowVersionId = published.id;
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: before.revision, reason: "Audit Run claim." });
		const run = readExecutionRuns(root).runs[0]!;
		expect(run).toBeDefined();
		const claimAudit = loadSessionLog(root).entries.find((entry) => entry.id === claim.auditId)!;
		expect(claimAudit.details).toMatchObject({ runId: run.id, runRevision: run.revision, cycle: run.cycle.number });
		const { queryLogWithMeta } = await import("../session-log.js");
		expect(queryLogWithMeta(root, { runId: run.id, all: true }).entries.map((entry) => entry.id)).toContain(claim.auditId);
	});

	it("rejects transition with pending ACs and requires passage after completion", async () => {
		const root = fixture();
		configureHarness(root);
		const initial = resolveAgentDirection(root, "ITEM-1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "codex", capability: "write_code", actor: "implementer", expectedRevision: initial.revision, reason: "Claim para teste." });
		expect(claim).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		const rejected = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: claim.afterRevision,
			reason: "Request review.",
			actor: "implementer",
		});
		expect(rejected).toMatchObject({
			outcome: "rejected",
			reasonCode: "PENDING_ACCEPTANCE_CRITERIA",
			recoveryActions: [expect.stringContaining("AC pendente")],
		});

		const completed = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: claim.afterRevision,
			evidence: ["Regression suite passed"],
			reason: "Criterion verified.",
			actor: "implementer",
			executorId: "codex",
		});
		const accepted = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: completed.afterRevision,
			reason: "Request review.",
			actor: "implementer",
		});

		expect(accepted).toMatchObject({ outcome: "rejected", beforeRevision: completed.afterRevision, reasonCode: "CANONICAL_PASSAGE_REQUIRED" });
		expect(accepted.nextDirection.item).toMatchObject({ id: "ITEM-1", stage: "code" });
		expect(accepted.afterRevision).toBe(completed.afterRevision);
	});

	it("requires canonical passage for agent stage changes and leaves workflow untouched", async () => {
		const root = fixture();
		configureHarness(root);
		const before = resolveAgentDirection(root, "ITEM-1");
		const claimed = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: before.revision, reason: "Claim for canonical passage regression." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflowBefore = readFileSync(workflowPath, "utf8");
		const transition = await requestTransitionOperation(root, { itemId: "ITEM-1", targetStageId: "review", actor: "agent:test", expectedRevision: claimed.afterRevision, reason: "Attempt split transition." });
		expect(transition).toMatchObject({ outcome: "rejected", reasonCode: "PENDING_ACCEPTANCE_CRITERIA" });
		expect(readFileSync(workflowPath, "utf8")).toBe(workflowBefore);
	});

	it("allows an audited human administrative transition without completing pending ACs", async () => {
		const root = fixture();
		configureHarness(root);
		const before = resolveAgentDirection(root, "ITEM-1");
		const accepted = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: before.revision,
			reason: "Supervisor approved implementation despite completion ACs.",
			actor: "human:owner",
			force: true,
		});

		expect(accepted).toMatchObject({ outcome: "accepted", reasonCode: "TRANSITION_COMPLETED" });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("- [ ] **AC1**");
		const auditEntry = loadSessionLog(root).entries.find((entry) => entry.id === accepted.auditId);
		expect(auditEntry?.details).toMatchObject({ administrativeOverride: true, pendingAcBypassed: "AC1" });
	});

	it("uses spec approval to enter Code while implementation ACs remain pending", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.stages = [
			{ id: "backlog", name: "Backlog", order: 0, zone: "todo" },
			{ id: "design", name: "Design", order: 1, zone: "doing" },
			{ id: "code", name: "Code", order: 2, zone: "doing" },
			{ id: "review", name: "Review", order: 3, zone: "doing" },
		];
		workflow.items[0].stage = "design";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));

		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(flowPath, [
			"id: controlled-flow",
			"version: 1.0.0",
			"name: Controlled Flow",
			"description: spec approval test",
			"defaultPolicy: default",
			"stages:",
			"  - id: backlog",
			"    name: Backlog",
			"    order: 0",
			"    zone: todo",
			"    agents: []",
			"  - id: design",
			"    name: Design",
			"    order: 1",
			"    zone: doing",
			"    agents: [\"analyst\"]",
			"    transitions:",
			"      - target: code",
			"    gate: null",
			"    phases:",
			"      initialState: define",
			"      states:",
			"        define:",
			"          id: define",
			"          label: Define",
			"          description: Spec is ready for human approval",
			"          transitions:",
			"            - target: handoff",
			"              gate: spec-approved",
			"        handoff:",
			"          id: handoff",
			"          label: Handoff",
			"          description: Approved for implementation",
			"  - id: code",
			"    name: Code",
			"    order: 2",
			"    zone: doing",
			"    agents: [\"implementer\"]",
			"  - id: review",
			"    name: Review",
			"    order: 3",
			"    zone: doing",
			"    agents: [\"reviewer\"]",
		].join("\n"));
		writeFileSync(join(fixtureDir(root), "harness", "v0.2.0", "gates", "spec-approved.yaml"), [
			"id: spec-approved",
			"name: Spec Approved",
			"type: human",
			"blocking: true",
			"blocksHandoff: true",
			"decisions:",
			"  approve: code",
			"  request-changes: design",
			"  reject: backlog",
		].join("\n"));

		const actor = "human:owner";
		const expectedRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const reason = "Spec approved; implementation ACs remain open.";
		const approvalRequest = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "code",
			expectedRevision,
			reason: "Request spec approval before implementation.",
			actor,
		});
		expect(approvalRequest).toMatchObject({
			outcome: "approval-required",
			reasonCode: "HUMAN_APPROVAL_REQUIRED",
			nextDirection: { pendingAC: undefined },
		});
		const gateDecisionCli = async (revision: string) => {
			const cwd = process.cwd();
			const output: string[] = [];
			const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
				output.push(String(chunk));
				return true;
			});
			const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const exitCode = process.exitCode;
			try {
				process.chdir(root);
				await operationCommand().parseAsync([
					"gate-decision", "ITEM-1", "--decision", "approve",
					"--expected-revision", revision, "--reason", reason,
				], { from: "user" });
			} finally {
				process.chdir(cwd);
				stdout.mockRestore();
				stderr.mockRestore();
				process.exitCode = exitCode;
			}
			return JSON.parse(output.join(""));
		};

		// No person confirmed at the terminal: the CLI does not sign, the domain
		// refuses and the item stays where it is (ITEM-10).
		setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
		const unsigned = await gateDecisionCli(expectedRevision);
		expect(unsigned).toMatchObject({ outcome: "rejected", humanRequired: true });
		expect(JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].stage).not.toBe("code");

		// A person is at the terminal and confirms the decision.
		setHumanPresenceConfirmerForTests(async () => null);
		const decision = await gateDecisionCli(resolveAgentDirection(root, "ITEM-1").revision);

		expect(decision).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED", next: { stage: "code", pendingAC: { id: "AC1" } } });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("- [ ] **AC1**");
	});

	it("ITEM-56 AC3: an expired handoff to a human does not block the human gate decision", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.stages = [
			{ id: "backlog", name: "Backlog", order: 0, zone: "todo" },
			{ id: "design", name: "Design", order: 1, zone: "doing" },
			{ id: "code", name: "Code", order: 2, zone: "doing" },
			{ id: "review", name: "Review", order: 3, zone: "doing" },
		];
		workflow.items[0].stage = "design";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));

		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(flowPath, [
			"id: controlled-flow",
			"version: 1.0.0",
			"name: Controlled Flow",
			"description: spec approval test",
			"defaultPolicy: default",
			"stages:",
			"  - id: backlog",
			"    name: Backlog",
			"    order: 0",
			"    zone: todo",
			"    agents: []",
			"  - id: design",
			"    name: Design",
			"    order: 1",
			"    zone: doing",
			"    agents: [\"analyst\"]",
			"    transitions:",
			"      - target: code",
			"    gate: null",
			"    phases:",
			"      initialState: define",
			"      states:",
			"        define:",
			"          id: define",
			"          label: Define",
			"          description: Spec is ready for human approval",
			"          transitions:",
			"            - target: handoff",
			"              gate: spec-approved",
			"        handoff:",
			"          id: handoff",
			"          label: Handoff",
			"          description: Approved for implementation",
			"  - id: code",
			"    name: Code",
			"    order: 2",
			"    zone: doing",
			"    agents: [\"implementer\"]",
			"  - id: review",
			"    name: Review",
			"    order: 3",
			"    zone: doing",
			"    agents: [\"reviewer\"]",
		].join("\n"));
		writeFileSync(join(fixtureDir(root), "harness", "v0.2.0", "gates", "spec-approved.yaml"), [
			"id: spec-approved",
			"name: Spec Approved",
			"type: human",
			"blocking: true",
			"blocksHandoff: true",
			"decisions:",
			"  approve: code",
			"  request-changes: design",
			"  reject: backlog",
		].join("\n"));

		const actor = "human:owner";
		const expectedRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const reason = "Spec approved; implementation ACs remain open.";
		const approvalRequest = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "code",
			expectedRevision,
			reason: "Request spec approval before implementation.",
			actor,
		});
		expect(approvalRequest).toMatchObject({
			outcome: "approval-required",
			reasonCode: "HUMAN_APPROVAL_REQUIRED",
			nextDirection: { pendingAC: undefined },
		});
		// The approval request waits on a human whose handoff deadline already passed.
		const waiting = JSON.parse(readFileSync(workflowPath, "utf8"));
		waiting.items[0].handoff = { from: "analyst", to: "human", summary: "Awaiting approval", evidence: [], timestamp: "2026-09-10T10:00:00.000Z", expiresAt: "2026-09-10T10:30:00.000Z" };
		writeFileSync(workflowPath, JSON.stringify(waiting, null, 2));
		const cwd = process.cwd();
		const output: string[] = [];
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			output.push(String(chunk));
			return true;
		});
		// A person is at the terminal and confirms the decision (ITEM-10).
		setHumanPresenceConfirmerForTests(async () => null);
		try {
			process.chdir(root);
			await operationCommand().parseAsync([
				"gate-decision", "ITEM-1", "--decision", "approve",
				"--expected-revision", expectedRevision, "--reason", reason,
			], { from: "user" });
		} finally {
			process.chdir(cwd);
			stdout.mockRestore();
		}
		const decision = JSON.parse(output.join(""));

		expect(decision).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED", next: { stage: "code", pendingAC: { id: "AC1" } } });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("- [ ] **AC1**");
	});

	it("rejects a forced transition without a human actor", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const rejected = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: before.revision,
			reason: "Attempt bypass.",
			actor: "implementer",
			force: true,
		});

		expect(rejected).toMatchObject({ outcome: "rejected", reasonCode: "ADMINISTRATIVE_OVERRIDE_REQUIRED" });
	});

	it("requires actor identity for AC completion and transitions", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const complete = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: before.revision,
			evidence: ["Regression suite passed"],
			reason: "Criterion verified.",
			actor: "",
		});
		expect(complete).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_REQUIRED" });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("- [ ] **AC1");

		const transition = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: before.revision,
			reason: "Request review.",
			actor: "",
		});
		expect(transition).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_REQUIRED" });
	});

	it("enforces a blocking stage gate before handoff", async () => {
		const root = fixture();
		configureHarness(root, "review-gate");
		configurePassageRuntimeBindings(root);
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf-8").replace("- [ ] **AC1**", "- [x] **AC1**"));
		writeFileSync(
			join(fixtureDir(root), "harness", "v0.2.0", "gates", "review-gate.yaml"),
			"id: review-gate\nname: Review Gate\ntype: automated\nblocking: true\nblocksHandoff: true\n",
		);
		const before = resolveAgentDirection(root, "ITEM-1");
		const claimed = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf-8"));
		claimed.items[0].claimedBy = "implementer";
		claimed.items[0].claimExecutorId = "executor:test";
		claimed.items[0].claimCapability = "write_code";
		claimed.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(claimed, null, 2));
		const current = resolveAgentDirection(root, "ITEM-1");
		const result = await requestHandoffOperation(root, {
			itemId: "ITEM-1",
			to: "reviewer",
			executorId: "executor:test",
			summary: "Ready for review",
			evidence: ["tests passed"],
			expectedRevision: current.revision,
			reason: "Request gated handoff.",
			actor: "implementer",
		});
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "GATE_CHECK_UNCONFIGURED" });
		const after = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf-8"));
		expect(after.items[0]).toMatchObject({ claimedBy: "implementer" });
		expect(after.items[0].handoff).toBeUndefined();
	});

	it("replaces the inbound handoff when its actor completes the claimed stage", async () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf-8").replace("- [ ] **AC1**", "- [x] **AC1**"));
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.items[0].claimedBy = "implementer";
		workflow.items[0].claimExecutorId = "executor:test";
		workflow.items[0].claimCapability = "write_code";
		workflow.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		workflow.items[0].handoff = { from: "design", to: "agent:test", summary: "Incoming", evidence: [], timestamp: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), executorId: "executor:test" };
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await requestHandoffOperation(root, {
			itemId: "ITEM-1", to: "reviewer", executorId: "executor:test", summary: "Outgoing", evidence: ["tests passed"],
			expectedRevision: before.revision, reason: "Advance to review.", actor: "implementer",
		});
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
		const after = JSON.parse(readFileSync(workflowPath, "utf-8"));
		expect(after.items[0].handoff).toMatchObject({ from: "implementer", to: "reviewer" });
		expect(after.items[0]).not.toHaveProperty("claimedBy");
		expect(after.items[0]).not.toHaveProperty("claimExecutorId");
		expect(after.items[0]).not.toHaveProperty("claimExpiresAt");
	});

	it("replaces an expired handoff so a completed claim can reach the next actor", async () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf-8").replace("- [ ] **AC1**", "- [x] **AC1**"));
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		Object.assign(workflow.items[0], {
			claimedBy: "implementer",
			claimExecutorId: "executor:test",
			claimCapability: "write_code",
			claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
			handoff: { from: "old-executor", to: "reviewer", summary: "expired", evidence: [], timestamp: "2026-09-10T10:00:00.000Z", expiresAt: "2026-09-10T10:01:00.000Z" },
		});
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await requestHandoffOperation(root, {
			itemId: "ITEM-1", to: "reviewer", executorId: "executor:test", actor: "implementer",
			summary: "Fresh handoff", evidence: ["tests passed"], expectedRevision: before.revision, reason: "Substituir handoff expirado.",
		});
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
		expect(persisted.handoff).toMatchObject({ from: "implementer", to: "reviewer", summary: "Fresh handoff" });
		expect(persisted.handoffHistory).toEqual([expect.objectContaining({ summary: "expired", status: "expired" })]);
	});

	it("rejects a claim from an actor that is not assigned to the current stage", async () => {
		const root = fixture();
		configureHarness(root);
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await (await import("./service.js")).claimOperation(root, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "executor:test", capability: "read_code",
			expectedRevision: before.revision, reason: "Invalid actor claim.",
		});
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_NOT_ALLOWED" });
	});

	it("lets an MCP executor assume the sole workflow role allowed at the stage", async () => {
		const root = fixture();
		configureHarness(root);
		configurePassageRuntimeBindings(root);
		const rolesDir = join(fixtureDir(root), "harness", "v0.2.0", "roles");
		writeFileSync(join(rolesDir, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
		const agentsPath = join(fixtureDir(root), "agents.json");
		const agents = JSON.parse(readFileSync(agentsPath, "utf8"));
		agents.runtimeBindings = [];
		writeFileSync(agentsPath, JSON.stringify(agents, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await claimOperation(root, {
			itemId: "ITEM-1", actor: "mcp:codex-mcp-client", executorId: "codex", capability: "write_code",
			expectedRevision: before.revision, reason: "MCP executor acquires the configured code-stage role.",
		});
		expect(result).toMatchObject({
			outcome: "accepted",
			reasonCode: "CLAIM_ACCEPTED",
			nextDirection: { item: { claimedBy: "implementer", claimExecutorId: "codex" } },
		});
	});

	it("allows only the current handoff recipient to claim before the stage transition", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].handoff = {
			status: "pending",
			from: "implementer",
			to: "reviewer",
			summary: "Implementation ready for review.",
			evidence: ["tests passed"],
			timestamp: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
			executorId: "codex",
		};
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));

		const before = resolveAgentDirection(root, "ITEM-1");
		const accepted = await claimOperation(root, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "codex", capability: "review_code",
			expectedRevision: before.revision, reason: "Accept the directed review handoff.",
		});
		expect(accepted).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED", nextDirection: { item: { claimedBy: "reviewer", claimExecutorId: "codex" } } });

		const stored = JSON.parse(readFileSync(workflowPath, "utf8"));
		expect(stored.items[0].handoff.status).toBe("accepted");
		const completed = await recordExecutionEvent(root, { itemId: "ITEM-1", executorId: "codex", actor: "reviewer", status: "succeeded", expectedRevision: accepted.afterRevision, reason: "Complete the accepted handoff." });
		expect(completed).toMatchObject({ outcome: "accepted", reasonCode: "EVENT_RECORDED" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff.status).toBe("completed");
		stored.items[0].claimedBy = undefined;
		stored.items[0].claimExecutorId = undefined;
		stored.items[0].claimExpiresAt = undefined;
		writeFileSync(workflowPath, JSON.stringify(stored, null, 2));
		const mismatchRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const mismatchedExecutor = await claimOperation(root, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "other", capability: "review_code",
			expectedRevision: mismatchRevision, reason: "The winner may use its own executor instead of the legacy handoff executor.",
		});
		expect(mismatchedExecutor).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED", nextDirection: { item: { claimExecutorId: "other" } } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].claimExecutorId).toBe("other");
	});

	it("lets the recipient take an expired handoff as an audited late acceptance (ITEM-56)", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].handoff = { from: "implementer", to: "implementer", summary: "Expired", evidence: [], timestamp: "2026-09-10T10:00:00.000Z", expiresAt: "2026-09-10T10:01:00.000Z", status: "pending" };
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const lateClaim = await claimOperation(root, { itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code", expectedRevision: before.revision, reason: "Expiry ends the reservation, not the handoff." });
		expect(lateClaim).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff).toMatchObject({ status: "accepted", lateAcceptance: true });
	});

	it("lets the recipient renew its claim after an accepted handoff expires", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		workflow.items[0].handoff = { from: "implementer", to: "implementer", summary: "Accepted", evidence: [], timestamp: "2026-09-10T10:00:00.000Z", expiresAt: "2026-09-10T10:01:00.000Z", status: "accepted" };
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const renewed = await claimOperation(root, { itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code", expectedRevision: before.revision, reason: "An accepted handoff no longer gates the recipient." });
		expect(renewed).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
	});

	it("records a cancelled handoff in history when the source rolls it back", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { claimedBy: "agent:test", claimExecutorId: "executor:test", claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), handoff: { from: "agent:test", to: "reviewer", summary: "Cancel me", evidence: ["test"], timestamp: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), status: "pending" } });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const cancelled = await rollbackHandoffOperation(root, { itemId: "ITEM-1", actor: "agent:test", expectedRevision: before.revision, reason: "Source cancelled the pending handoff." });
		expect(cancelled).toMatchObject({ outcome: "accepted", reasonCode: "HANDOFF_ROLLED_BACK" });
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
		expect(persisted.handoff).toBeUndefined();
		expect(persisted.handoffHistory).toEqual([expect.objectContaining({ to: "reviewer", summary: "Cancel me", status: "cancelled" })]);
	});

	it("executes an automatic on_enter hook that requires the newly acquired claim", async () => {
		const root = fixture();
		configureHarness(root);
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(
			flowPath,
			readFileSync(flowPath, "utf8").replace(
				"    agents: [\"implementer\"]",
				"    agents: [\"implementer\"]\n    hooks:\n      on_enter:\n        - action: capture_baseline\n          auto: true\n          requires_claim: true",
			),
		);

		const before = resolveAgentDirection(root, "ITEM-1");
		const claimed = await claimOperation(root, {
			itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code",
			expectedRevision: before.revision, reason: "Acquire claim and execute the configured entry hook.",
		});

		expect(claimed).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		const stored = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
		expect(stored.items[0]).not.toHaveProperty("securityBaseline");
		expect(storedBaseline(root, stored.items[0])).toMatchObject({ version: "1", capturedAt: expect.any(String), fingerprint: expect.any(String) });
		expect(stored.items[0].securityBaselineRef).toMatchObject({ path: "reports/security/ITEM-1.baseline.json", fingerprint: expect.any(String) });
	});

	it("AC5: a failure between the baseline file and workflow.json leaves no orphan reference and no orphan file", async () => {
		const root = fixture();
		configureHarness(root);
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(
			flowPath,
			readFileSync(flowPath, "utf8").replace(
				"    agents: [\"implementer\"]",
				"    agents: [\"implementer\"]\n    hooks:\n      on_enter:\n        - action: capture_baseline\n          auto: true\n          requires_claim: true",
			),
		);
		const before = resolveAgentDirection(root, "ITEM-1");
		let injected = false;
		setWorkspaceTransactionFailureInjectorForTests((point) => {
			if (point !== "after-prepare" || injected) return;
			injected = true;
			throw new Error("INJECTED_BETWEEN_FILE_AND_WORKFLOW");
		});
		try {
			await claimOperation(root, {
				itemId: "ITEM-1", actor: "implementer", executorId: "codex", capability: "write_code",
				expectedRevision: before.revision, reason: "Claim with an injected failure.",
			}).catch(() => undefined);
		} finally { setWorkspaceTransactionFailureInjectorForTests(undefined); }
		expect(injected).toBe(true);
		const stored = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
		expect(stored.items[0].securityBaselineRef).toBeUndefined();
		expect(existsSync(join(fixtureDir(root), baselineSnapshotPath("ITEM-1")))).toBe(false);
	});

	it("requires a canonical passage when entering a stage with an exit gate", async () => {
		const root = fixture();
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.template = "security-flow";
		workflow.harnessVersion = "v0.2.0";
		workflow.stages[0].allow = ["security"];
		workflow.stages.push({ id: "security", name: "Security", order: 1, zone: "doing" });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const harness = join(fixtureDir(root), "harness", "v0.2.0");
		mkdirSync(join(harness, "flows"), { recursive: true });
		mkdirSync(join(harness, "gates"), { recursive: true });
		writeFileSync(join(harness, "flows", "security-flow.yaml"), [
			"id: security-flow", "version: 1.0.0", "name: Security Flow", "description: test", "defaultPolicy: default", "stages:",
			"  - id: code", "    name: Code", "    order: 0", "    zone: doing", "    agents: [agent:test]", "    gate: null", "    transitions:", "      - target: security",
			"  - id: security", "    name: Security", "    order: 1", "    zone: doing", "    agents: [security]", "    gate: human-approved",
		].join("\n"));
		writeFileSync(join(harness, "gates", "human-approved.yaml"), "id: human-approved\nname: Human Approved\ntype: human\nblocking: true\nblocksHandoff: true\ndecisions:\n  approve: done\n");
		const claimed = JSON.parse(readFileSync(workflowPath, "utf-8"));
		claimed.items[0].claimedBy = "agent:test";
		claimed.items[0].claimExecutorId = "executor:test";
		claimed.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(claimed, null, 2));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf-8").replace("- [ ] **AC1", "- [x] **AC1"));
		const before = resolveAgentDirection(root, "ITEM-1");
		const transition = await requestTransitionOperation(root, { itemId: "ITEM-1", targetStageId: "security", actor: "agent:test", expectedRevision: before.revision, reason: "Enter security." });
		expect(transition).toMatchObject({ outcome: "rejected", reasonCode: "CANONICAL_PASSAGE_REQUIRED" });
		expect(transition.nextDirection.item).toMatchObject({ stage: "code" });
	});

it("allows a backward correction via rework operation without the destination exit gate", async () => {
		const root = fixture();
		configureHarness(root, "code-reviewed");
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.items[0].stage = "review";
		workflow.items[0].claimedBy = "reviewer";
		workflow.items[0].claimExecutorId = "codex";
		workflow.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf-8").replace("- [ ] **AC1", "- [x] **AC1"));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await requestReworkOperation(root, {
			itemId: "ITEM-1",
			actor: "reviewer",
			executorId: "codex",
			expectedRevision: before.revision,
			reason: "Return for review corrections.",
			acceptanceCriteria: [{ description: "Correção de erro detectado na revisão." }],
		});
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED", nextDirection: { item: { stage: "code" } } });
		expect(result.nextDirection.item).toMatchObject({ stage: "code" });
	});

	it("returns Review to Code through the canonical rework operation with new pending ACs", async () => {
		const root = fixture();
		configureHarness(root);
		writeFileSync(
			join(fixtureDir(root), "specs", "controlled-operation", "acceptance.md"),
			"# Acceptance Criteria\n\n- [x] **AC1**: operation is controlled\n",
		);
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1**", "- [x] **AC1"));
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.items[0].stage = "review";
		workflow.items[0].claimedBy = "reviewer";
		workflow.items[0].claimExecutorId = "codex";
		workflow.items[0].claimExpiresAt = new Date(Date.now() + 60_000).toISOString();
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const result = await requestReworkOperation(root, {
			itemId: "ITEM-1",
			actor: "reviewer",
			executorId: "codex",
			expectedRevision: before.revision,
			reason: "Cobrir erro de execução antes de liberar a revisão.",
			acceptanceCriteria: [{ description: "O dispatcher deve liberar claim após falha de processo." }],
		});
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED", nextDirection: { item: { stage: "code" }, pendingAC: { id: "AC2" } } });
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8"));
		expect(persisted.items[0].handoff).toMatchObject({ from: "reviewer", to: "implementer" });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("**AC2 — Correção de revisão**: O dispatcher deve liberar claim");
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "acceptance.md"), "utf8")).toContain("**AC2 — Correção de revisão**: O dispatcher deve liberar claim");
		expect(loadSessionLog(root).entries.some((entry) => entry.action === "agent_transition_requested" && entry.details?.reasonCode === "REWORK_REQUESTED")).toBe(true);
	});

	it("requires the rework operation for Review → Code, then permits the new pending AC and clears reviewer runtime state", async () => {
		const root = fixture();
		configureHarness(root);
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		Object.assign(workflow.items[0], {
			stage: "review",
			claimedBy: "reviewer",
			claimExecutorId: "codex",
			claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
			activityStatus: "started",
			activityStartedAt: "2026-09-10T10:00:00.000Z",
			lastHeartbeatAt: "2026-09-10T10:01:00.000Z",
			lastFailure: { code: "OLD_FAILURE", message: "stale", recovery: "retry", at: "2026-09-10T10:02:00.000Z" },
			retryCount: 2,
		});
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const direct = await requestTransitionOperation(root, {
			itemId: "ITEM-1", targetStageId: "code", actor: "reviewer", expectedRevision: before.revision, reason: "Return to code.",
		});
		expect(direct).toMatchObject({ outcome: "rejected", reasonCode: "REWORK_OPERATION_REQUIRED" });
		const rework = await requestReworkOperation(root, {
			itemId: "ITEM-1", actor: "reviewer", executorId: "codex", expectedRevision: before.revision,
			reason: "Registrar correção encontrada no review.",
			acceptanceCriteria: [{ description: "O retorno de revisão preserva somente o handoff do implementer." }],
		});
		expect(rework).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED", nextDirection: { item: { stage: "code" } } });
		expect(readFileSync(join(fixtureDir(root), "specs", "controlled-operation", "spec.md"), "utf8")).toContain("**AC2 — Correção de revisão**: O retorno de revisão preserva somente o handoff do implementer.");
		const persisted = JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
		expect(persisted).toMatchObject({ stage: "code", handoff: { from: "reviewer", to: "implementer" } });
		expect(persisted).not.toHaveProperty("activityStatus");
		expect(persisted).not.toHaveProperty("activityStartedAt");
		expect(persisted).not.toHaveProperty("lastHeartbeatAt");
		expect(persisted).not.toHaveProperty("lastFailure");
		expect(persisted).not.toHaveProperty("retryCount");
	});

	it("requires a signed gate decision bound to the current revision and reason", async () => {
		const root = fixture();
		const actor = "human:owner";
		const expectedRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const base = { itemId: "ITEM-1", decision: "approve" as const, actor, expectedRevision, reason: "Approved" };
		expect(await decideGateOperation(root, base)).toMatchObject({ outcome: "rejected", reasonCode: "SIGNED_OPERATION_REQUIRED" });
		const proof = signLocalOperation(root, actor, "gate.decision", { itemId: base.itemId, decision: base.decision, expectedRevision, reason: base.reason });
		expect(await decideGateOperation(root, { ...base, reason: "Forged", proof })).toMatchObject({ outcome: "rejected", reasonCode: "SIGNED_OPERATION_REQUIRED" });
		expect(await decideGateOperation(root, { ...base, proof })).toMatchObject({ outcome: "rejected", reasonCode: "GATE_NOT_WAITING" });
	});

	it("returns approval-required without crossing a blocking human gate", async () => {
		const root = fixture();
		const initial = resolveAgentDirection(root, "ITEM-1");
		completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: initial.revision,
			evidence: ["Regression suite passed"],
			reason: "Criterion verified.",
			actor: "agent:test",
		});
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf-8"));
		workflow.template = "controlled-flow";
		workflow.harnessVersion = "v0.1.0";
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));

		const harness = join(fixtureDir(root), "harness", "v0.1.0");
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
				"    gate: gates/human-review.yaml",
				"    transitions:",
				"      - target: review",
				"  - id: review",
				"    name: Review",
				"    order: 1",
				"    zone: doing",
			].join("\n"),
		);
		writeFileSync(
			join(harness, "gates", "human-review.yaml"),
			[
				"id: human-review",
				"name: Human Review",
				"type: human",
				"blocking: true",
				"description: explicit human approval",
			].join("\n"),
		);

		const beforeRequest = resolveAgentDirection(root, "ITEM-1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: beforeRequest.revision, reason: "Claim para teste." });
		const completed = completeAcOperation(root, { itemId: "ITEM-1", acId: "AC1", expectedRevision: claim.afterRevision, evidence: ["Gate regression criterion complete"], reason: "Criterion verified.", actor: "agent:test", executorId: "test" });
		const result = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: completed.afterRevision,
			reason: "Request review.",
			actor: "agent:test",
		});

		expect(result).toMatchObject({
			outcome: "approval-required",
			reasonCode: "HUMAN_APPROVAL_REQUIRED",
			beforeRevision: completed.afterRevision,
			afterRevision: completed.afterRevision,
		});
		expect(resolveAgentDirection(root, "ITEM-1").item).toMatchObject({ stage: "code" });
	});

	it("resumes the waiting Run after an authenticated human gate decision", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, {
			name: "Human gate resume",
			actor: "human:owner",
			content: {
				name: "Human gate resume",
				initialStageId: "code",
				stages: [
					{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] },
					{ id: "review", allow: ["reviewer"], preferredExecutor: "opencode", transitions: [{ target: "done" }] },
					{ id: "done", allow: ["reviewer"], final: true },
				],
			},
		});
		const draft = createWorkflowDraft(root, created.definition.id, "human:owner");
		const content = structuredClone(draft.content);
		content.stages.find((stage) => stage.id === "code")!.gate = "human-review";
		content.stages.find((stage) => stage.id === "review")!.hooks = { on_enter: [{ action: "capture_baseline", auto: true, requiresClaim: false }] };
		const gateDir = join(fixtureDir(root), "harness", "v0.2.0", "gates");
		mkdirSync(gateDir, { recursive: true });
		writeFileSync(join(gateDir, "human-review.yaml"), "id: human-review\nname: Human Review\ntype: human\nblocking: true\ndescription: Explicit human approval\ndecisions:\n  approve: review\n");
	const rolesDir = join(fixtureDir(root), "harness", "v0.2.0", "roles");
	mkdirSync(rolesDir, { recursive: true });
	writeFileSync(join(rolesDir, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
	writeFileSync(join(rolesDir, "reviewer.yaml"), "id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n");
		updateWorkflowDraft(root, created.definition.id, { expectedRevision: draft.revision, actor: "human:owner", content });
		const published = publishSigned(root, created.definition.id, { expectedRevision: draft.revision + 1, actor: "human:owner", reason: "Publish human gate resume workflow." });
		const workflowPath = join(getLetraDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, workflowVersionNumber: published.number, claimedBy: "implementer", claimExecutorId: "codex", claimCapability: "write_code", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		configurePassageRuntimeBindings(root);
		const now = new Date().toISOString();
		const run = { id: "run-human-gate", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-human-gate", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "waiting-human" as const };
		createExecutionRun(root, run);
		// The public Run query (`letra direction --run`) is the revision operations compare (ITEM-39).
		const before = resolveDirection(root, { runId: run.id });
		const decision = { itemId: "ITEM-1", decision: "approve" as const, actor: "human:owner", expectedRevision: before.revision, reason: "Human approved the review gate." };
		const proof = signLocalOperation(root, decision.actor, "gate.decision", { itemId: decision.itemId, decision: decision.decision, expectedRevision: decision.expectedRevision, reason: decision.reason });
		const approved = await decideGateOperation(root, { ...decision, proof });
		expect(approved).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED", nextDirection: { item: { stage: "review" } } });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff).toMatchObject({ to: "reviewer" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].handoff).not.toHaveProperty("targetExecutorId");
		expect(storedBaseline(root, JSON.parse(readFileSync(workflowPath, "utf8")).items[0])).toMatchObject({ version: "1", capturedAt: expect.any(String) });
		const waitingRun = readExecutionRuns(root).runs[0];
		expect(waitingRun).toMatchObject({ id: run.id, status: "queued", revision: 2, workflowStageId: "review", cycle: { number: 1, endedAt: expect.any(String) }, gateDecisions: [{ gateId: "human-review", decision: "approve", decidedBy: "human:owner" }] });

		const resumed = await claimOperation(root, { itemId: "ITEM-1", actor: "reviewer", executorId: "opencode", capability: "review_code", expectedRevision: approved.afterRevision, reason: "Resume after human approval." });
		expect(resumed).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED", nextDirection: { run: { id: run.id, status: "running" } } });
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ id: run.id, status: "running", revision: 3, workflowStageId: "review", cycle: { number: 2, endedAt: null }, binding: { roleId: "reviewer", executorId: "opencode" } });
	});

	it("refuses passage at a human gate until a per-item human decision exists (ITEM-10)", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, {
			name: "Human gate resume",
			actor: "human:owner",
			content: {
				name: "Human gate resume",
				initialStageId: "code",
				stages: [
					{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] },
					{ id: "review", allow: ["reviewer"], preferredExecutor: "opencode", transitions: [{ target: "done" }] },
					{ id: "done", allow: ["reviewer"], final: true },
				],
			},
		});
		const draft = createWorkflowDraft(root, created.definition.id, "human:owner");
		const content = structuredClone(draft.content);
		content.stages.find((stage) => stage.id === "code")!.gate = "human-review";
		content.stages.find((stage) => stage.id === "review")!.hooks = { on_enter: [{ action: "capture_baseline", auto: true, requiresClaim: false }] };
		const gateDir = join(fixtureDir(root), "harness", "v0.2.0", "gates");
		mkdirSync(gateDir, { recursive: true });
		writeFileSync(join(gateDir, "human-review.yaml"), "id: human-review\nname: Human Review\ntype: human\nblocking: true\nblocksHandoff: true\ndescription: Explicit human approval\ndecisions:\n  approve: review\n");
	const rolesDir = join(fixtureDir(root), "harness", "v0.2.0", "roles");
	mkdirSync(rolesDir, { recursive: true });
	writeFileSync(join(rolesDir, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
	writeFileSync(join(rolesDir, "reviewer.yaml"), "id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n");
		updateWorkflowDraft(root, created.definition.id, { expectedRevision: draft.revision, actor: "human:owner", content });
		const published = publishSigned(root, created.definition.id, { expectedRevision: draft.revision + 1, actor: "human:owner", reason: "Publish human gate resume workflow." });
		const workflowPath = join(getLetraDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, workflowVersionNumber: published.number, claimedBy: "implementer", claimExecutorId: "codex", claimCapability: "write_code", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		configurePassageRuntimeBindings(root);
		const now = new Date().toISOString();
		const run = { id: "run-human-gate-passage", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-human-gate-passage", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "waiting-human" as const };
		createExecutionRun(root, run);
		const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
		writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
		const before = resolveDirection(root, { runId: run.id });
		const passageInput = { itemId: "ITEM-1", targetStageId: "review", to: "reviewer", actor: "implementer", executorId: "codex", runId: run.id, summary: "Ready for review", evidence: ["tests passed"], expectedRevision: before.revision, reason: "Try to cross the human gate." };
		const refused = requestPassageOperation(root, passageInput);
		expect(refused).toMatchObject({ outcome: "rejected", reasonCode: "HUMAN_APPROVAL_REQUIRED", reason: expect.stringContaining("gate-decision") });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].stage).toBe("code");

		// A global `status: approved` in the gate file must not release the gate (AC2).
		const gateFile = join(gateDir, "human-review.yaml");
		writeFileSync(gateFile, readFileSync(gateFile, "utf8") + "status: approved\n");
		const stillRefused = requestPassageOperation(root, { ...passageInput, expectedRevision: resolveDirection(root, { runId: run.id }).revision });
		expect(stillRefused).toMatchObject({ outcome: "rejected", reasonCode: "HUMAN_APPROVAL_REQUIRED" });
		expect(JSON.parse(readFileSync(workflowPath, "utf8")).items[0].stage).toBe("code");

		const current = resolveDirection(root, { runId: run.id });
		const decision = { itemId: "ITEM-1", decision: "approve" as const, actor: "human:owner", expectedRevision: current.revision, reason: "Human approved the review gate." };
		const proof = signLocalOperation(root, decision.actor, "gate.decision", { itemId: decision.itemId, decision: decision.decision, expectedRevision: decision.expectedRevision, reason: decision.reason });
		const approved = await decideGateOperation(root, { ...decision, proof });
		expect(approved).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED", nextDirection: { item: { stage: "review" } } });
		expect(readExecutionRuns(root).runs[0]).toMatchObject({ gateDecisions: [{ gateId: "human-review", decision: "approve", decidedBy: "human:owner" }] });
	});

	describe("passage addressed to a person at a blocking human gate", () => {
		/** An item claimed in `code`, whose blocking human gate leads to `next` (a role's stage or the end). */
		function humanGateFixture(next: "review" | "done", { acDone = true } = {}) {
			const root = fixture();
			configureHarness(root);
			configurePassageRuntimeBindings(root);
			const gatesDir = join(fixtureDir(root), "harness", "v0.2.0", "gates");
			mkdirSync(gatesDir, { recursive: true });
			writeFileSync(join(gatesDir, "human-review.yaml"), `id: human-review\nname: Human Review\ntype: human\nblocking: true\nblocksHandoff: true\ndescription: Explicit human approval\ndecisions:\n  approve: ${next}\n`);
			const rolesDir = join(fixtureDir(root), "harness", "v0.2.0", "roles");
			writeFileSync(join(rolesDir, "implementer.yaml"), "id: implementer\nlabel: Implementer\nallowedStages:\n  - code\ncapabilities:\n  - read_code\n  - write_code\n  - run_tests\n");
			writeFileSync(join(rolesDir, "reviewer.yaml"), "id: reviewer\nlabel: Reviewer\nallowedStages:\n  - review\ncapabilities:\n  - read_code\n  - review_code\n  - run_tests\n");
			const created = createWorkflowDefinition(root, {
				name: "Human gate",
				actor: "human:owner",
				content: {
					name: "Human gate",
					initialStageId: "code",
					stages: [
						{ id: "code", allow: ["implementer"], gate: "human-review", transitions: [{ target: next }] },
						...(next === "review" ? [{ id: "review", allow: ["reviewer"], transitions: [{ target: "done" }] }] : []),
						{ id: "done", final: true },
					],
				},
			});
			const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish human gate workflow." });
			const workflowPath = join(fixtureDir(root), "workflow.json");
			const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
			Object.assign(workflow.items[0], { workflowVersionId: published.id, workflowVersionNumber: published.number, claimedBy: "implementer", claimExecutorId: "codex", claimCapability: "write_code", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
			writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
			if (acDone) {
				const specPath = join(fixtureDir(root), "specs", "controlled-operation", "spec.md");
				writeFileSync(specPath, readFileSync(specPath, "utf8").replace("- [ ] **AC1", "- [x] **AC1"));
			}
			const now = new Date().toISOString();
			const runId = "run-human-recipient";
			createExecutionRun(root, {
				id: runId, workspaceId: fixtureDir(root), itemId: "ITEM-1",
				binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" },
				authorization: { kind: "manual", actorId: "human:owner", referenceId: "fixture", grantedAt: now, revision: "sha256:fixture" },
				workflowVersionId: published.id, workflowStageId: "code",
				cycle: { number: 1, startedAt: now, endedAt: null },
				lease: { expiresAt: new Date(Date.now() + 60_000).toISOString(), heartbeatAt: null, ttlMinutes: 1 },
				revision: 1, directionRevision: "sha256:fixture", createdAt: now, updatedAt: now,
				result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running",
			});
			const ask = (over: Partial<Parameters<typeof requestPassageOperation>[1]> = {}) =>
				requestPassageOperation(root, {
					itemId: "ITEM-1", targetStageId: next, to: "human", actor: "implementer", executorId: "codex", runId,
					summary: "Waiting for approval", evidence: ["tests passed"],
					expectedRevision: resolveDirection(root, { runId, executorId: "codex" }).revision,
					reason: "Ask a person to approve.", ...over,
				});
			const item = () => JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
			return { root, runId, ask, item };
		}

		it.each([
			["review", "human"],
			["done", "human"],
			["done", "human:owner"],
		] as const)("keeps the item in its stage when the target is %s and the recipient is %s", (next, to) => {
			const { root, runId, ask, item } = humanGateFixture(next);
			expect(ask({ to })).toMatchObject({ outcome: "accepted", reasonCode: "HUMAN_GATE_WAITING", nextDirection: { item: { stage: "code" }, run: { id: runId, status: "waiting-human" } } });
			expect(item()).toMatchObject({ stage: "code", handoff: { from: "implementer", to } });
			expect(item().claimedBy).toBeUndefined();
			expect(readExecutionRuns(root).runs[0]).toMatchObject({ status: "waiting-human", workflowStageId: "code", gateDecisions: [] });
		});

		it.each(["review", "done"] as const)("moves the item to %s only with the human decision", async (next) => {
			const { root, runId, ask, item } = humanGateFixture(next);
			ask();
			const current = resolveDirection(root, { runId });
			const decision = { itemId: "ITEM-1", decision: "approve" as const, actor: "human:owner", expectedRevision: current.revision, reason: "Approved." };
			const proof = signLocalOperation(root, decision.actor, "gate.decision", { itemId: decision.itemId, decision: decision.decision, expectedRevision: decision.expectedRevision, reason: decision.reason });
			expect(await decideGateOperation(root, { ...decision, proof })).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
			expect(item().stage).toBe(next);
			expect(readExecutionRuns(root).runs[0]).toMatchObject({ status: next === "done" ? "completed" : "queued", gateDecisions: [{ gateId: "human-review", decision: "approve", decidedBy: "human:owner" }] });
		});

		it("asks for approval with criteria still pending, since nothing leaves the stage", () => {
			const { ask, item } = humanGateFixture("review", { acDone: false });
			expect(ask()).toMatchObject({ outcome: "accepted", reasonCode: "HUMAN_GATE_WAITING" });
			expect(item().stage).toBe("code");
		});

		it("still refuses a destination the workflow does not configure", () => {
			const { ask, item } = humanGateFixture("review");
			expect(ask({ targetStageId: "done" })).toMatchObject({ outcome: "rejected", reasonCode: "TRANSITION_NOT_CONFIGURED" });
			expect(item().stage).toBe("code");
		});
	});

	it("runs validation through the shared service and audits its result", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");

		const result = await runValidationOperation(root, {
			itemId: "ITEM-1",
			expectedRevision: before.revision,
			reason: "Verify workspace before completion.",
			actor: resolveLocalIdentity(root).id,
		});

		expect(result).toMatchObject({
			outcome: "accepted",
			beforeRevision: before.revision,
			reasonCode: "VALIDATION_COMPLETED",
			validation: expect.objectContaining({
				failed: 0,
			}),
		});
		expect(result.afterRevision).not.toBe(before.revision);
		expect(result.auditId).toMatch(/^log-/);
		const stored = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf-8"));
		expect(stored.items[0].validation).toMatchObject({
			schemaVersion: "1",
			outcome: "accepted",
			summary: { failed: 0 },
		});
	});

	it("requires canonical passage after Code to Review validation", async () => {
		const root = fixture();
		configureHarness(root, "code-reviewed");
		writeFileSync(
			join(fixtureDir(root), "harness", "v0.2.0", "gates", "code-reviewed.yaml"),
			"id: code-reviewed\nname: Code reviewed\ntype: automated\nblocking: true\nstatus: pending\ncheck_type: validation\n",
		);
		const initial = resolveAgentDirection(root, "ITEM-1");
		const claimedWorkflow = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8"));
		Object.assign(claimedWorkflow.items[0], { claimedBy: "agent:test", claimExecutorId: "test", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify(claimedWorkflow, null, 2));
		const claimRevision = resolveAgentDirection(root, "ITEM-1").revision;
		const completed = completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: claimRevision,
			evidence: ["criterion complete"],
			reason: "Complete criterion before review.",
			actor: "agent:test",
			executorId: "test",
		});
		expect(completed).toMatchObject({ outcome: "accepted", reasonCode: "AC_COMPLETED" });
		const validation = await runValidationOperation(root, {
			itemId: "ITEM-1",
			expectedRevision: completed.afterRevision,
			reason: "Validate before review.",
			actor: "agent:test",
			executorId: "test",
		});
		expect(validation).toMatchObject({ outcome: "accepted", reasonCode: "VALIDATION_COMPLETED" });
		const transition = await requestTransitionOperation(root, {
			itemId: "ITEM-1",
			targetStageId: "review",
			expectedRevision: validation.afterRevision,
			reason: "Request review immediately after validation.",
			actor: "agent:test",
		});
		expect(transition).toMatchObject({ outcome: "rejected", reasonCode: "CANONICAL_PASSAGE_REQUIRED" });
	});

	it("validates against the explicitly selected Run direction", async () => {
		const root = fixture();
		configureHarness(root);
		const created = createWorkflowDefinition(root, { name: "Validation Run", actor: "human:owner", content: { name: "Validation Run", initialStageId: "code", stages: [{ id: "code", allow: ["implementer"], transitions: [{ target: "review" }] }, { id: "review", allow: ["reviewer"], final: true }] } });
		const published = publishSigned(root, created.definition.id, { expectedRevision: 1, actor: "human:owner", reason: "Publish validation flow." });
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { workflowVersionId: published.id, claimedBy: "implementer", claimExecutorId: "codex", claimExpiresAt: new Date(Date.now() + 60_000).toISOString() });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const now = new Date().toISOString();
		const run = { id: "run-validation", workspaceId: fixtureDir(root), itemId: "ITEM-1", binding: { actorId: "implementer", identityId: "implementer", roleId: "implementer", executorId: "codex" }, authorization: { kind: "manual" as const, actorId: "human:owner", referenceId: "grant-validation", grantedAt: now, revision: "sha256:grant" }, workflowVersionId: published.id, workflowStageId: "code", cycle: { number: 1, startedAt: now, endedAt: null }, lease: null, revision: 1, directionRevision: "sha256:direction", createdAt: now, updatedAt: now, result: null, handoffs: [], gateDecisions: [], evidence: [], status: "running" as const };
		createExecutionRun(root, run);
		const direction = resolveDirection(root, { runId: run.id });
		const validation = await runValidationOperation(root, { itemId: run.itemId, runId: run.id, expectedRevision: direction.revision, reason: "Validate the explicitly selected Run.", actor: "implementer", executorId: "codex" });
		expect(validation).toMatchObject({ outcome: "accepted", reasonCode: "VALIDATION_COMPLETED" });
	});

	it("uses the same validation operation through the CLI command", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const cwd = process.cwd();
		const output: string[] = [];
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			output.push(String(chunk));
			return true;
		});
		try {
			process.chdir(root);
			await operationCommand().parseAsync([
				"validate", "--item", "ITEM-1", "--expected-revision", before.revision,
				"--reason", "CLI validation contract.",
			], { from: "user" });
		} finally {
			process.chdir(cwd);
			stdout.mockRestore();
		}
		expect(JSON.parse(output.join("") as string)).toMatchObject({
			outcome: "accepted",
			reasonCode: "VALIDATION_COMPLETED",
		});
		const stored = JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf-8"));
		expect(stored.items[0].validation).toMatchObject({ outcome: "accepted" });
	});

	it("exposes expired-claim recovery as a revision-checked CLI operation", async () => {
		const root = fixture();
		const workflowPath = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
		Object.assign(workflow.items[0], { claimedBy: "implementer", claimExecutorId: "codex", claimCapability: "write_code", claimExpiresAt: new Date(Date.now() - 60_000).toISOString(), handoff: { from: "design", to: "implementer", summary: "Expired work assignment", evidence: ["prior-run"], timestamp: new Date(Date.now() - 120_000).toISOString(), expiresAt: new Date(Date.now() - 60_000).toISOString() } });
		writeFileSync(workflowPath, JSON.stringify(workflow, null, 2));
		const before = resolveAgentDirection(root, "ITEM-1");
		const cwd = process.cwd();
		const output: string[] = [];
		const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { output.push(String(chunk)); return true; });
		try {
			process.chdir(root);
			await operationCommand().parseAsync(["reclaim-expired-claims", "--item", "ITEM-1", "--expected-revision", before.revision, "--reason", "Recover expired lease for the next canonical operation."], { from: "user" });
		} finally {
			process.chdir(cwd);
			stdout.mockRestore();
		}
		expect(JSON.parse(output.join(""))).toMatchObject({ outcome: "accepted", reasonCode: "CLAIMS_RECLAIMED" });
		const recoveredItem = JSON.parse(readFileSync(workflowPath, "utf8")).items[0];
		expect(recoveredItem).not.toHaveProperty("claimedBy");
		expect(recoveredItem).not.toHaveProperty("handoff");
		expect(recoveredItem.handoffHistory).toEqual([expect.objectContaining({ status: "expired", summary: "Expired work assignment" })]);
	});

	it("writes spec.md atomically — no .tmp files remain after completion", async () => {
		const root = fixture();
		const before = resolveAgentDirection(root, "ITEM-1");
		const claim = await claimOperation(root, { itemId: "ITEM-1", executorId: "test", capability: "write_code", actor: "agent:test", expectedRevision: before.revision, reason: "Claim para teste." });

		completeAcOperation(root, {
			itemId: "ITEM-1",
			acId: "AC1",
			expectedRevision: claim.afterRevision,
			evidence: ["Atomic write verified"],
			reason: "Demonstrate atomic write.",
			actor: "agent:test",
			executorId: "test",
		});

		const specDir = join(fixtureDir(root), "specs", "controlled-operation");
		const specContent = readFileSync(join(specDir, "spec.md"), "utf-8");
		expect(specContent).toMatch(/- \[x\] \*\*AC1/);
		const files = readdirSync(specDir);
		expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
	});
});
