import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedFlowStage } from "@letra/types";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { resolveActiveFlow } from "../flow-definition/resolve.js";
import { publishSigned } from "../test/publish-signed.js";
import {
	createWorkflowDefinition,
	validateWorkflowContent,
	type WorkflowDefinitionContent,
} from "../workflow-versions/service.js";
import { effectivePolicy, gateDecisionPolicy, stageActionPolicy } from "./policy.js";
import { fixtureDir } from "../test/workspace-fixture.js";

// ITEM-69 (spec zonas-e-politica-por-acao): zones, declared policy and the
// commitment transition, as validated on publication and read by the resolver.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const content = (
	stages: WorkflowDefinitionContent["stages"],
	initialStageId = stages[0]?.id ?? "",
): WorkflowDefinitionContent => ({
	name: "Policy",
	initialStageId,
	stages,
});

const base = (extra: Record<string, unknown> = {}): WorkflowDefinitionContent["stages"] => [
	{ id: "rascunho", transitions: [{ target: "code" }], ...extra },
	{ id: "code", transitions: [{ target: "done" }] },
	{ id: "done", final: true },
];

function codes(value: WorkflowDefinitionContent) {
	return validateWorkflowContent(value).errors.map(({ code, path }) => ({ code, path }));
}

describe("AC1 — valid zones", () => {
	it.each(["preparation", "ready", "flow", "done", "todo", "doing"])(
		"accepts zone %s",
		(zone) => {
			const stages = base();
			stages[1] = { ...stages[1], id: "code", zone };
			expect(
				codes(content(stages)).filter((error) => error.code === "STAGE_ZONE_INVALID"),
			).toEqual([]);
		},
	);

	it("refuses any other zone with STAGE_ZONE_INVALID and its path", () => {
		const stages = base();
		stages[1] = { ...stages[1], id: "code", zone: "backlog" };
		expect(codes(content(stages))).toContainEqual({
			code: "STAGE_ZONE_INVALID",
			path: "stages.1.zone",
		});
	});

	it("resolves doing as flow and todo as preparation, without rewriting the published version", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-zones-"));
		roots.push(root);
		mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
		writeFileSync(
			join(fixtureDir(root), "identity", "local.json"),
			JSON.stringify({
				id: "human:owner",
				osUser: "owner",
				hostname: "test-host",
				createdAt: new Date().toISOString(),
			}),
		);
		writeFileSync(
			join(fixtureDir(root), "workflow.json"),
			JSON.stringify({
				version: "1.0",
				name: "Zones",
				createdAt: "",
				updatedAt: "",
				stages: [],
				items: [],
				tools: [],
			}),
		);
		const created = createWorkflowDefinition(root, {
			name: "Zones",
			actor: "human:owner",
			content: content([
				{ id: "backlog", zone: "todo", transitions: [{ target: "code" }] },
				{ id: "code", zone: "doing", transitions: [{ target: "review" }] },
				{ id: "review", transitions: [{ target: "done" }] },
				{ id: "done", final: true },
			]),
		});
		const version = publishSigned(root, created.definition.id, {
			expectedRevision: 1,
			actor: "human:owner",
			reason: "Zones",
		});
		const zones = resolveActiveFlow(root).flow?.stages.map((stage) => [stage.id, stage.zone]);
		expect(zones).toEqual([
			["backlog", "preparation"],
			["code", "flow"],
			["review", "flow"],
			["done", "done"],
		]);
		// The published snapshot keeps what was written.
		expect(version.content.stages[0]).toMatchObject({ zone: "todo" });
	});

	it("never infers ready", () => {
		const root = mkdtempSync(join(tmpdir(), "letra-zones-"));
		roots.push(root);
		mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
		writeFileSync(
			join(fixtureDir(root), "identity", "local.json"),
			JSON.stringify({
				id: "human:owner",
				osUser: "owner",
				hostname: "test-host",
				createdAt: new Date().toISOString(),
			}),
		);
		writeFileSync(
			join(fixtureDir(root), "workflow.json"),
			JSON.stringify({
				version: "1.0",
				name: "Zones",
				createdAt: "",
				updatedAt: "",
				stages: [],
				items: [],
				tools: [],
			}),
		);
		const created = createWorkflowDefinition(root, {
			name: "Zones",
			actor: "human:owner",
			content: content(base()),
		});
		publishSigned(root, created.definition.id, {
			expectedRevision: 1,
			actor: "human:owner",
			reason: "Zones",
		});
		expect(resolveActiveFlow(root).flow?.stages.map((stage) => stage.zone)).toEqual([
			"preparation",
			"flow",
			"done",
		]);
	});

	it("types ResolvedFlowStage.zone with the four new values only", () => {
		expectTypeOf<NonNullable<ResolvedFlowStage["zone"]>>().toEqualTypeOf<
			"preparation" | "ready" | "flow" | "done"
		>();
	});
});

describe("AC2 — declared policy is validated", () => {
	it("accepts actions, transitions[].policy and object gate decisions", () => {
		const stages: WorkflowDefinitionContent["stages"] = [
			{
				id: "rascunho",
				zone: "preparation",
				actions: {
					create: { actors: ["human", "agent"], agent: "on-request" },
					update: { actors: ["agent"] },
					delete: { actors: ["human"], presence: "required" },
					activate: { agent: "autonomous", presence: "none" },
					reorder: { actors: ["human", "agent"], agent: "on-request" },
				},
				transitions: [
					{ target: "spec-review", policy: { actors: ["agent"], agent: "autonomous" } },
				],
			},
			{
				id: "spec-review",
				actors: "human-only",
				gate: {
					id: "spec-approved",
					type: "human",
					decisions: {
						approve: {
							target: "pronto",
							commitment: true,
							policy: { presence: "required" },
						},
						"request-changes": { target: "rascunho" },
						reject: "rascunho",
					},
				},
			},
			{ id: "pronto", zone: "ready", transitions: [{ target: "done" }] },
			{ id: "done", final: true },
		];
		expect(validateWorkflowContent(content(stages))).toEqual({ valid: true, errors: [] });
	});

	it.each([
		[
			"an actor outside human/agent",
			{ actions: { create: { actors: ["robot"] } } },
			"stages.0.actions.create.actors.0",
		],
		[
			"an agent mode outside on-request/autonomous",
			{ actions: { update: { agent: "sometimes" } } },
			"stages.0.actions.update.agent",
		],
		[
			"a presence outside none/required",
			{ actions: { delete: { presence: "maybe" } } },
			"stages.0.actions.delete.presence",
		],
		[
			"an unknown action",
			{ actions: { archive: { actors: ["human"] } } },
			"stages.0.actions.archive",
		],
		[
			"an invalid transition policy",
			{ transitions: [{ target: "code", policy: { actors: ["robot"] } }] },
			"stages.0.transitions.0.policy.actors.0",
		],
	])("refuses %s with POLICY_INVALID and the path", (_label, extra, path) => {
		expect(codes(content(base(extra)))).toContainEqual({ code: "POLICY_INVALID", path });
	});

	it("refuses an invalid policy on a gate decision", () => {
		const stages = base({
			gate: {
				id: "g",
				type: "human",
				decisions: { approve: { target: "code", policy: { presence: "always" } } },
			},
		});
		expect(codes(content(stages))).toContainEqual({
			code: "POLICY_INVALID",
			path: "stages.0.gate.decisions.approve.policy.presence",
		});
	});
});

describe("AC8 — publication checks the commitment into ready", () => {
	const withReady = (
		edge: Record<string, unknown>,
		decision?: unknown,
	): WorkflowDefinitionContent["stages"] => [
		{
			id: "rascunho",
			transitions: [{ target: "pronto", ...edge }],
			...(decision
				? { gate: { id: "g", type: "human", decisions: { approve: decision } } }
				: {}),
		},
		{ id: "pronto", zone: "ready", transitions: [{ target: "done" }] },
		{ id: "done", final: true },
	];

	it("refuses a transition to ready without commitment (COMMITMENT_REQUIRED)", () => {
		expect(codes(content(withReady({})))).toContainEqual({
			code: "COMMITMENT_REQUIRED",
			path: "stages.0.transitions.0",
		});
	});

	it("refuses a gate decision to ready without commitment, in string or object form", () => {
		expect(codes(content(withReady({ commitment: true }, "pronto")))).toContainEqual({
			code: "COMMITMENT_REQUIRED",
			path: "stages.0.gate.decisions.approve",
		});
		expect(
			codes(content(withReady({ commitment: true }, { target: "pronto" }))),
		).toContainEqual({ code: "COMMITMENT_REQUIRED", path: "stages.0.gate.decisions.approve" });
	});

	it("refuses commitment: true with a target outside ready (COMMITMENT_TARGET_INVALID)", () => {
		const stages = base();
		stages[0] = { id: "rascunho", transitions: [{ target: "code", commitment: true }] };
		expect(codes(content(stages))).toContainEqual({
			code: "COMMITMENT_TARGET_INVALID",
			path: "stages.0.transitions.0",
		});
		const decision = base({
			gate: {
				id: "g",
				type: "human",
				decisions: { approve: { target: "code", commitment: true } },
			},
		});
		expect(codes(content(decision))).toContainEqual({
			code: "COMMITMENT_TARGET_INVALID",
			path: "stages.0.gate.decisions.approve",
		});
	});

	it("accepts the commitment edge and counts a decision target as reachable", () => {
		expect(validateWorkflowContent(content(withReady({ commitment: true }))).valid).toBe(true);
		const onlyByDecision: WorkflowDefinitionContent["stages"] = [
			{
				id: "spec-review",
				gate: {
					id: "g",
					type: "human",
					decisions: { approve: { target: "pronto", commitment: true } },
				},
			},
			{ id: "pronto", zone: "ready", transitions: [{ target: "done" }] },
			{ id: "done", final: true },
		];
		expect(validateWorkflowContent(content(onlyByDecision))).toEqual({
			valid: true,
			errors: [],
		});
	});
});

describe("AC3 — effective policy layers", () => {
	it("the action decides when declared, else the stage's actors, else any", () => {
		const humanOnly = {
			actors: "human-only" as const,
			actions: { create: { actors: ["agent" as const] } },
		};
		expect(stageActionPolicy(humanOnly, "create")).toMatchObject({
			actors: ["agent"],
			agent: "autonomous",
			presence: "none",
		});
		expect(stageActionPolicy(humanOnly, "update")).toMatchObject({ actors: ["human"] });
		expect(stageActionPolicy({}, "delete")).toMatchObject({ actors: ["human", "agent"] });
		expect(stageActionPolicy(undefined, "activate")).toMatchObject({
			actors: ["human", "agent"],
			presence: "none",
		});
	});

	it("a human gate decision means presence: required unless declared", () => {
		const gate = {
			type: "human" as const,
			decisionRules: { reject: { target: "x", policy: { presence: "none" as const } } },
		};
		expect(gateDecisionPolicy(undefined, gate, "approve")).toMatchObject({
			presence: "required",
			presenceDeclared: false,
		});
		expect(gateDecisionPolicy(undefined, gate, "reject")).toMatchObject({
			presence: "none",
			presenceDeclared: true,
		});
		expect(effectivePolicy(undefined, undefined).presence).toBe("none");
	});
});
