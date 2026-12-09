import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDirection } from "../agent-direction/service.js";
import { backlogAdd } from "../commands/flow-backlog.js";
import { workflowPublishCommand } from "../commands/flow-workflow.js";
import operationCommand from "../commands/operation.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { signLocalOperation } from "../identity/signing.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { closeSessionLogHandles, loadSessionLog } from "../session-log.js";
import { publishSigned } from "../test/publish-signed.js";
import { itemActionPresenceDetails, transitionPresenceDetails } from "../workflow-policy/policy.js";
import {
	createWorkflowDefinition,
	createWorkflowDraft,
	listWorkflowVersions,
	publishWorkflowDraft,
	updateWorkflowDraft,
	type WorkflowDefinitionContent,
	workflowPublicationDetails,
} from "../workflow-versions/service.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import {
	activateWorkOperation,
	createItemOperation,
	decideGateOperation,
	deleteItemOperation,
	directionForOperation,
	requestHandoffOperation,
	requestPassageOperation,
	requestReworkOperation,
	requestTransitionOperation,
	updateItemOperation,
} from "./service.js";
import { fixtureDir } from "../test/workspace-fixture.js";

// ITEM-69 (spec zonas-e-politica-por-acao): who may create, change, activate,
// remove and move an item, and with what supervision, is decided by the
// published workflow version; `ready` is entered only by the commitment.

const HUMAN = "human:owner";
const AGENT = "agent:claude-code";
const roots: string[] = [];
let previousEnv: Record<string, string | undefined>;
let previousExitCode: typeof process.exitCode;

beforeEach(() => {
	previousEnv = { AI_AGENT: process.env.AI_AGENT };
	previousExitCode = process.exitCode;
	process.exitCode = undefined;
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
	if (previousEnv.AI_AGENT === undefined) Reflect.deleteProperty(process.env, "AI_AGENT");
	else process.env.AI_AGENT = previousEnv.AI_AGENT;
	process.exitCode = previousExitCode;
	setHumanPresenceConfirmerForTests(null);
	vi.restoreAllMocks();
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Stages = WorkflowDefinitionContent["stages"];
type ItemSeed = { id: string; stage: string; spec?: string };

/** Workspace with a published version of `stages` and the human gate `spec-approved` in the harness. */
function workspace(
	stages: Stages,
	items: ItemSeed[] = [{ id: "ITEM-1", stage: stages[0]?.id ?? "" }],
): { root: string; workflowId: string } {
	const root = mkdtempSync(join(tmpdir(), "letra-zones-policy-"));
	roots.push(root);
	const letra = fixtureDir(root);
	mkdirSync(join(letra, "identity"), { recursive: true });
	writeFileSync(
		join(letra, "identity", "local.json"),
		JSON.stringify({
			id: HUMAN,
			osUser: "owner",
			hostname: "test-host",
			createdAt: new Date().toISOString(),
		}),
	);
	const harness = join(letra, "harness", "v0.2.0");
	for (const dir of ["flows", "gates", "roles"])
		mkdirSync(join(harness, dir), { recursive: true });
	writeFileSync(
		join(harness, "gates", "spec-approved.yaml"),
		"id: spec-approved\nname: Spec Approved\ntype: human\nblocking: true\ndescription: Human approves the spec\ndecisions:\n  approve: code\n  reject: rascunho\n",
	);
	writeFileSync(
		join(letra, "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Policy",
				createdAt: "2026-11-29T00:00:00.000Z",
				updatedAt: "2026-11-29T00:00:00.000Z",
				harnessVersion: "v0.2.0",
				stages: stages.map((stage, order) => ({ id: stage.id, name: stage.id, order })),
				items: items.map((item) => ({
					description: `Item ${item.id}`,
					createdAt: "2026-11-29T00:00:00.000Z",
					...item,
				})),
				tools: [],
			},
			null,
			2,
		),
	);
	for (const item of items) {
		if (!item.spec) continue;
		mkdirSync(join(letra, "specs", item.spec), { recursive: true });
		writeFileSync(
			join(letra, "specs", item.spec, "spec.md"),
			"# Spec\n\n## Acceptance Criteria\n\n- [x] **AC1**: done\n",
		);
	}
	const created = createWorkflowDefinition(root, {
		name: "Policy",
		actor: HUMAN,
		content: { name: "Policy", initialStageId: stages[0]?.id, stages },
	});
	publishSigned(root, created.definition.id, {
		expectedRevision: 1,
		actor: HUMAN,
		reason: "Publish policy workflow.",
	});
	return { root, workflowId: created.definition.id };
}

/** rascunho (no roles) → code (implementer) → done; `rascunho` gets `extra`. */
function flow(extra: Record<string, unknown> = {}): Stages {
	return [
		{ id: "rascunho", transitions: [{ target: "code" }], ...extra },
		{ id: "code", allow: ["implementer"], transitions: [{ target: "done" }] },
		{ id: "done", final: true },
	];
}

/** A version edited outside the domain (or published before ITEM-69) that enters `ready` without commitment. */
function dropCommitment(root: string, workflowId: string): void {
	const dir = join(fixtureDir(root), "workflow-definitions", workflowId, "versions");
	for (const file of readdirSync(dir)) {
		const path = join(dir, file);
		const version = JSON.parse(readFileSync(path, "utf8"));
		for (const stage of version.content.stages)
			for (const edge of stage.transitions ?? []) edge.commitment = undefined;
		writeFileSync(path, JSON.stringify(version, null, 2));
	}
}

const items = (root: string) =>
	JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items as Array<{
		id: string;
		stage: string;
		description: string;
	}>;
const revision = (root: string, itemId?: string) =>
	itemId ? directionForOperation(root, { itemId }).revision : resolveDirection(root).revision;
const auditOf = (root: string, reasonCode: string) =>
	loadSessionLog(root).entries.find((entry) => entry.details?.reasonCode === reasonCode);

type Action = "create" | "update" | "activate" | "delete";
async function act(
	action: Action,
	root: string,
	actor: string,
	extra: Record<string, unknown> = {},
) {
	const reason = `Policy ${action}.`;
	if (action === "create")
		return createItemOperation(root, {
			id: "ITEM-2",
			description: "New item",
			stage: "rascunho",
			expectedRevision: revision(root),
			reason,
			actor,
			...extra,
		});
	if (action === "update")
		return updateItemOperation(root, {
			itemId: "ITEM-1",
			description: "Changed",
			expectedRevision: revision(root, "ITEM-1"),
			reason,
			actor,
			...extra,
		});
	if (action === "activate")
		return activateWorkOperation(root, {
			itemId: "ITEM-1",
			expectedRevision: revision(root, "ITEM-1"),
			reason,
			actor,
			...extra,
		});
	return deleteItemOperation(root, {
		itemId: "ITEM-1",
		expectedRevision: revision(root, "ITEM-1"),
		reason,
		actor,
		...extra,
	});
}
const accepted: Record<Action, string> = {
	create: "ITEM_CREATED",
	update: "ITEM_UPDATED",
	activate: "WORK_ACTIVATED",
	delete: "ITEM_DELETED",
};

/** Runs `letra operation <args>` in the workspace and returns the printed result. */
async function cli(root: string, args: string[]): Promise<Record<string, unknown>> {
	const output: string[] = [];
	const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output.push(String(chunk));
		return true;
	});
	const cwd = process.cwd();
	try {
		process.chdir(root);
		await operationCommand().parseAsync(args, { from: "user" });
	} finally {
		process.chdir(cwd);
		write.mockRestore();
	}
	return JSON.parse(output.join(""));
}

describe("AC3 — layered policy for create, update, activate and delete", () => {
	const ACTIONS: Action[] = ["create", "update", "activate", "delete"];

	it.each(ACTIONS)(
		"%s: the declared action decides, even against the stage's actors",
		async (action) => {
			const { root } = workspace(
				flow({ actors: "human-only", actions: { [action]: { actors: ["agent"] } } }),
			);
			expect(await act(action, root, AGENT)).toMatchObject({
				outcome: "accepted",
				reasonCode: accepted[action],
			});
		},
	);

	it.each(ACTIONS)("%s: without an action, the stage's actors decide", async (action) => {
		const { root } = workspace(flow({ actors: "human-only" }));
		expect(await act(action, root, AGENT)).toMatchObject({
			outcome: "rejected",
			reasonCode: "STAGE_HUMAN_ONLY",
		});
		expect(await act(action, root, HUMAN)).toMatchObject({
			outcome: "accepted",
			reasonCode: accepted[action],
		});
	});

	it.each(ACTIONS)("%s: without either, any actor may act", async (action) => {
		const { root } = workspace(flow());
		expect(await act(action, root, AGENT)).toMatchObject({
			outcome: "accepted",
			reasonCode: accepted[action],
		});
	});
});

describe("AC4 — activate and delete follow the workflow", () => {
	it.each(["activate", "delete"] as const)(
		"%s accepts an agent: actor where the policy admits agents",
		async (action) => {
			const { root } = workspace(
				flow({ actions: { [action]: { actors: ["human", "agent"] } } }),
			);
			expect(await act(action, root, AGENT)).toMatchObject({
				outcome: "accepted",
				reasonCode: accepted[action],
			});
			expect(auditOf(root, accepted[action])?.details?.by).toBe(AGENT);
		},
	);

	it.each(["activate", "delete"] as const)(
		"%s refuses an agent with STAGE_HUMAN_ONLY and humanRequired where only humans may, leaving the item",
		async (action) => {
			const { root } = workspace(flow({ actions: { [action]: { actors: ["human"] } } }));
			const before = items(root);
			expect(await act(action, root, AGENT)).toMatchObject({
				outcome: "rejected",
				reasonCode: "STAGE_HUMAN_ONLY",
				humanRequired: true,
			});
			expect(items(root)).toEqual(before);
		},
	);

	it("no code rule refuses an actor in the four operations", () => {
		const source = readFileSync(join(__dirname, "service.ts"), "utf8");
		const body = (name: string) => {
			const start = source.indexOf(`export async function ${name}(`);
			const next = source.indexOf("\nexport ", start + 1);
			const locked = source.indexOf(`async function ${name}Locked(`);
			const lockedBody =
				locked >= 0 ? source.slice(locked, source.indexOf("\nexport ", locked)) : "";
			return source.slice(start, next) + lockedBody;
		};
		for (const name of ["activateWorkOperation", "deleteItemOperation"])
			expect(body(name)).not.toContain("requireLocalHumanStrict");
		for (const name of [
			"createItemOperation",
			"updateItemOperation",
			"activateWorkOperation",
			"deleteItemOperation",
		])
			expect(body(name)).not.toContain("HUMAN_ACTOR_REQUIRED");
	});
});

describe("AC5 — agent-only actions", () => {
	it.each(["create", "update", "activate", "delete"] as const)(
		"%s refuses a verified human with ACTOR_NOT_ALLOWED and humanRequired: false",
		async (action) => {
			const { root } = workspace(flow({ actions: { [action]: { actors: ["agent"] } } }));
			expect(await act(action, root, HUMAN)).toMatchObject({
				outcome: "rejected",
				reasonCode: "ACTOR_NOT_ALLOWED",
				humanRequired: false,
			});
		},
	);
});

describe("AC6 — MCP and CLI surfaces", () => {
	/** Calls an MCP tool the way an agent does: get_direction first, then the tool with that revision. */
	async function mcp(
		root: string,
		name: string,
		args: Record<string, unknown> & { itemId: string },
	) {
		const server = createLetraMcpServer(root);
		const client = new Client({ name: "letra-test", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		const json = (result: Awaited<ReturnType<typeof client.callTool>>) =>
			JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "null");
		try {
			const direction = json(
				await client.callTool({
					name: "get_direction",
					arguments: { itemId: args.itemId },
				}),
			);
			const result = await client.callTool({
				name,
				arguments: { ...args, expectedRevision: direction.revision },
			});
			return json(result);
		} finally {
			await client.close();
			await server.close();
		}
	}

	it("the MCP exposes activate_work and delete_item, acting as the MCP client", async () => {
		const { root } = workspace(flow(), [
			{ id: "ITEM-1", stage: "rascunho" },
			{ id: "ITEM-3", stage: "rascunho" },
		]);
		expect(
			await mcp(root, "activate_work", { itemId: "ITEM-1", reason: "Ativar pelo MCP." }),
		).toMatchObject({ outcome: "accepted", reasonCode: "WORK_ACTIVATED" });
		expect(auditOf(root, "WORK_ACTIVATED")?.details?.by).toBe("mcp:letra-test");
		expect(
			await mcp(root, "delete_item", { itemId: "ITEM-3", reason: "Remover pelo MCP." }),
		).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_DELETED" });
		expect(auditOf(root, "ITEM_DELETED")?.details?.by).toBe("mcp:letra-test");
	});

	it("the MCP tools are refused by the workflow, not by a check of their own", async () => {
		const { root } = workspace(flow({ actions: { delete: { actors: ["human"] } } }));
		expect(
			await mcp(root, "delete_item", { itemId: "ITEM-1", reason: "Remover pelo MCP." }),
		).toMatchObject({
			outcome: "rejected",
			reasonCode: "STAGE_HUMAN_ONLY",
			humanRequired: true,
		});
		expect(items(root)).toHaveLength(1);
	});

	it("the CLI exposes operation delete-item and records the agent as actor", async () => {
		const { root } = workspace(flow());
		process.env.AI_AGENT = "claude-code_test";
		const result = await cli(root, [
			"delete-item",
			"ITEM-1",
			"--expected-revision",
			revision(root, "ITEM-1"),
			"--reason",
			"Remover pela CLI.",
		]);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_DELETED" });
		expect(auditOf(root, "ITEM_DELETED")?.details?.by).toBe(AGENT);
	});

	it("neither surface has a human check of its own for these operations", () => {
		const mcpSource = readFileSync(join(__dirname, "..", "mcp", "server.ts"), "utf8");
		for (const tool of ["activate_work", "delete_item"]) {
			const line =
				mcpSource
					.split("\n")
					.find((candidate) => candidate.includes(`registerTool("${tool}"`)) ?? "";
			expect(line).toContain("mcpActor()");
			expect(line).not.toMatch(/requireHumanActor|requireLocalHuman/);
		}
		expect(readFileSync(join(__dirname, "..", "commands", "operation.ts"), "utf8")).not.toMatch(
			/requireLocalHuman/,
		);
	});
});

describe("AC7 — presence where declared", () => {
	it("an action with presence: required refuses without proof and accepts with the board's proof", async () => {
		const { root } = workspace(flow({ actions: { create: { presence: "required" } } }));
		const expectedRevision = revision(root);
		const input = {
			id: "ITEM-2",
			description: "Needs presence",
			stage: "rascunho",
			expectedRevision,
			reason: "Create.",
			actor: HUMAN,
		};
		expect(await createItemOperation(root, input)).toMatchObject({
			outcome: "rejected",
			reasonCode: "HUMAN_PRESENCE_REQUIRED",
			humanRequired: true,
		});
		expect(items(root).map((item) => item.id)).toEqual(["ITEM-1"]);
		const proof = signLocalOperation(
			root,
			HUMAN,
			"item.create",
			itemActionPresenceDetails({ itemId: "ITEM-2", stage: "rascunho", expectedRevision }),
		);
		expect(await createItemOperation(root, { ...input, proof })).toMatchObject({
			outcome: "accepted",
			reasonCode: "ITEM_CREATED",
		});
	});

	it("the CLI asks for presence only where the policy declares it", async () => {
		const confirmer = vi.fn(async () => null);
		setHumanPresenceConfirmerForTests(confirmer);
		const required = workspace(flow({ actions: { create: { presence: "required" } } }));
		await backlogAdd(required.root, "Criado com presença");
		expect(confirmer).toHaveBeenCalledTimes(1);
		expect(auditOf(required.root, "ITEM_CREATED")?.details?.by).toBe(HUMAN);

		confirmer.mockClear();
		const free = workspace(flow());
		await backlogAdd(free.root, "Criado sem presença");
		expect(
			await cli(free.root, [
				"update-item",
				"ITEM-1",
				"--description",
				"Sem presença",
				"--expected-revision",
				revision(free.root, "ITEM-1"),
				"--reason",
				"Editar.",
			]),
		).toMatchObject({ outcome: "accepted" });
		expect(confirmer).not.toHaveBeenCalled();
	});

	it("a transition with presence: required refuses without proof, without moving the item, and accepts with proof", async () => {
		const { root } = workspace([
			{ id: "rascunho", transitions: [{ target: "code", policy: { presence: "required" } }] },
			{ id: "code", allow: ["implementer"], transitions: [{ target: "done" }] },
			{ id: "done", final: true },
		]);
		const expectedRevision = revision(root, "ITEM-1");
		const input = {
			itemId: "ITEM-1",
			targetStageId: "code",
			expectedRevision,
			reason: "Mover com presença.",
			actor: HUMAN,
			force: true,
		};
		expect(await requestTransitionOperation(root, input)).toMatchObject({
			outcome: "rejected",
			reasonCode: "HUMAN_PRESENCE_REQUIRED",
			humanRequired: true,
		});
		expect(items(root)[0]?.stage).toBe("rascunho");
		const proof = signLocalOperation(
			root,
			HUMAN,
			"transition.commit",
			transitionPresenceDetails({
				itemId: "ITEM-1",
				from: "rascunho",
				to: "code",
				expectedRevision,
			}),
		);
		expect(await requestTransitionOperation(root, { ...input, proof })).toMatchObject({
			outcome: "accepted",
			reasonCode: "TRANSITION_COMPLETED",
		});
		expect(items(root)[0]?.stage).toBe("code");
	});

	function gateFlow(decisions: Record<string, unknown>): Stages {
		return [
			{ id: "rascunho", transitions: [{ target: "spec-review" }] },
			{ id: "spec-review", gate: { id: "spec-approved", type: "human", decisions } },
			{ id: "code", allow: ["implementer"], transitions: [{ target: "done" }] },
			{ id: "done", final: true },
		];
	}

	it("a gate decision with presence: required refuses without proof and accepts the CLI's confirmed proof", async () => {
		const { root } = workspace(
			gateFlow({
				approve: { target: "code", policy: { presence: "required" } },
				reject: "rascunho",
			}),
			[{ id: "ITEM-1", stage: "spec-review" }],
		);
		const expectedRevision = revision(root, "ITEM-1");
		expect(
			await decideGateOperation(root, {
				itemId: "ITEM-1",
				decision: "approve",
				actor: HUMAN,
				expectedRevision,
				reason: "Aprovado.",
			}),
		).toMatchObject({
			outcome: "rejected",
			reasonCode: "HUMAN_PRESENCE_REQUIRED",
			humanRequired: true,
		});
		expect(items(root)[0]?.stage).toBe("spec-review");
		const confirmer = vi.fn(async () => null);
		setHumanPresenceConfirmerForTests(confirmer);
		expect(
			await cli(root, [
				"gate-decision",
				"ITEM-1",
				"--decision",
				"approve",
				"--expected-revision",
				revision(root, "ITEM-1"),
				"--reason",
				"Aprovado.",
			]),
		).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		expect(confirmer).toHaveBeenCalledTimes(1);
		expect(items(root)[0]?.stage).toBe("code");
	});

	it("a human gate decision without declaration still requires the signature", async () => {
		const { root } = workspace(gateFlow({ approve: "code", reject: "rascunho" }), [
			{ id: "ITEM-1", stage: "spec-review" },
		]);
		expect(
			await decideGateOperation(root, {
				itemId: "ITEM-1",
				decision: "approve",
				actor: HUMAN,
				expectedRevision: revision(root, "ITEM-1"),
				reason: "Aprovado.",
			}),
		).toMatchObject({
			outcome: "rejected",
			reasonCode: "SIGNED_OPERATION_REQUIRED",
			humanRequired: true,
		});
		expect(items(root)[0]?.stage).toBe("spec-review");
	});

	it("presence: none declared on a human gate decision accepts the human decision without proof, and the CLI does not ask", async () => {
		const { root } = workspace(
			gateFlow({
				approve: "code",
				reject: { target: "rascunho", policy: { presence: "none" } },
			}),
			[{ id: "ITEM-1", stage: "spec-review" }],
		);
		const confirmer = vi.fn(async () => null);
		setHumanPresenceConfirmerForTests(confirmer);
		expect(
			await cli(root, [
				"gate-decision",
				"ITEM-1",
				"--decision",
				"reject",
				"--expected-revision",
				revision(root, "ITEM-1"),
				"--reason",
				"Rejeitado.",
			]),
		).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		expect(confirmer).not.toHaveBeenCalled();
		expect(items(root)[0]?.stage).toBe("rascunho");
	});
});

describe("AC8 — commitment into ready", () => {
	/** rascunho → pronto (ready, commitment) → code → done; code can rework to pronto. */
	function readyFlow(): Stages {
		return [
			{ id: "rascunho", transitions: [{ target: "pronto", commitment: true }] },
			{ id: "pronto", zone: "ready", allow: ["reviewer"], transitions: [{ target: "code" }] },
			{
				id: "code",
				allow: ["implementer"],
				rework: { target: "pronto" },
				transitions: [{ target: "done" }],
			},
			{ id: "done", final: true },
		];
	}

	it("create_item in a ready stage is refused", async () => {
		const { root } = workspace(readyFlow());
		expect(
			await createItemOperation(root, {
				description: "Direto no pronto",
				stage: "pronto",
				expectedRevision: revision(root),
				reason: "Criar.",
				actor: HUMAN,
			}),
		).toMatchObject({ outcome: "rejected", reasonCode: "COMMITMENT_TRANSITION_REQUIRED" });
		expect(items(root)).toHaveLength(1);
	});

	it("request_transition, even forced, passage and handoff into ready without commitment are refused", async () => {
		const { root, workflowId } = workspace(readyFlow());
		dropCommitment(root, workflowId);
		const base = {
			itemId: "ITEM-1",
			targetStageId: "pronto",
			expectedRevision: revision(root, "ITEM-1"),
			reason: "Pular o compromisso.",
		};
		expect(await requestTransitionOperation(root, { ...base, actor: AGENT })).toMatchObject({
			outcome: "rejected",
			reasonCode: "COMMITMENT_TRANSITION_REQUIRED",
		});
		expect(
			await requestTransitionOperation(root, { ...base, actor: HUMAN, force: true }),
		).toMatchObject({ outcome: "rejected", reasonCode: "COMMITMENT_TRANSITION_REQUIRED" });
		const passage = {
			...base,
			to: "reviewer",
			executorId: "codex",
			summary: "Pronto",
			evidence: ["x"],
			actor: "implementer",
		};
		expect(requestPassageOperation(root, passage)).toMatchObject({
			outcome: "rejected",
			reasonCode: "COMMITMENT_TRANSITION_REQUIRED",
		});
		const { targetStageId: _target, ...handoff } = passage;
		expect(await requestHandoffOperation(root, handoff)).toMatchObject({
			outcome: "rejected",
			reasonCode: "COMMITMENT_TRANSITION_REQUIRED",
		});
		expect(items(root)[0]?.stage).toBe("rascunho");
	});

	it("request_rework into ready is refused", async () => {
		const { root } = workspace(readyFlow(), [{ id: "ITEM-1", stage: "code", spec: "s" }]);
		expect(
			await requestReworkOperation(root, {
				itemId: "ITEM-1",
				// The local human, who decides without a claim (ITEM-104).
				actor: HUMAN,
				expectedRevision: revision(root, "ITEM-1"),
				reason: "Voltar.",
				acceptanceCriteria: [{ description: "x" }],
			}),
		).toMatchObject({ outcome: "rejected", reasonCode: "COMMITMENT_TRANSITION_REQUIRED" });
		expect(items(root)[0]?.stage).toBe("code");
	});

	it("the commitment transition enters ready and its audit records commitment: true", async () => {
		const { root } = workspace([
			{
				id: "spec-review",
				gate: {
					id: "spec-approved",
					type: "human",
					decisions: {
						approve: {
							target: "pronto",
							commitment: true,
							policy: { presence: "none" },
						},
						reject: "spec-review",
					},
				},
			},
			{ id: "pronto", zone: "ready", transitions: [{ target: "code" }] },
			{ id: "code", allow: ["implementer"], transitions: [{ target: "done" }] },
			{ id: "done", final: true },
		]);
		expect(
			await decideGateOperation(root, {
				itemId: "ITEM-1",
				decision: "approve",
				actor: HUMAN,
				expectedRevision: revision(root, "ITEM-1"),
				reason: "Compromisso.",
			}),
		).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		expect(items(root)[0]?.stage).toBe("pronto");
		expect(auditOf(root, "GATE_DECISION_RECORDED")?.details).toMatchObject({
			to: "pronto",
			commitment: true,
		});
	});
});

describe("AC9 — honest audit of delegation", () => {
	const onRequest = () =>
		flow({
			actions: {
				create: { actors: ["human", "agent"], agent: "on-request" },
				update: { actors: ["human", "agent"], agent: "on-request" },
			},
		});

	it("records the agent as actor and the local human as onBehalfOf", async () => {
		const { root } = workspace(onRequest());
		expect(await act("create", root, AGENT, { onBehalfOf: HUMAN })).toMatchObject({
			outcome: "accepted",
			reasonCode: "ITEM_CREATED",
		});
		expect(auditOf(root, "ITEM_CREATED")?.details).toMatchObject({
			by: AGENT,
			onBehalfOf: HUMAN,
		});
	});

	it("refuses without onBehalfOf and with an onBehalfOf that is not the local identity", async () => {
		const { root } = workspace(onRequest());
		expect(await act("create", root, AGENT)).toMatchObject({
			outcome: "rejected",
			reasonCode: "ON_BEHALF_OF_REQUIRED",
		});
		expect(await act("create", root, AGENT, { onBehalfOf: "human:intruder" })).toMatchObject({
			outcome: "rejected",
			reasonCode: "ACTOR_IDENTITY_MISMATCH",
		});
		expect(items(root)).toHaveLength(1);
	});

	it("the CLI fills onBehalfOf with the local identity inside an agent, never recording the human as actor", async () => {
		const { root } = workspace(onRequest());
		process.env.AI_AGENT = "claude-code_test";
		const result = await cli(root, [
			"update-item",
			"ITEM-1",
			"--description",
			"A pedido",
			"--actor",
			HUMAN,
			"--expected-revision",
			revision(root, "ITEM-1"),
			"--reason",
			"Pedido do humano.",
		]);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_UPDATED" });
		expect(auditOf(root, "ITEM_UPDATED")?.details).toMatchObject({
			by: AGENT,
			onBehalfOf: HUMAN,
		});
		const humanActed = loadSessionLog(root).entries.filter(
			(entry) => entry.details?.onBehalfOf && String(entry.details.by).startsWith("human:"),
		);
		expect(humanActed).toEqual([]);
	});

	it("an autonomous action records no human", async () => {
		const { root } = workspace(flow());
		expect(await act("create", root, AGENT, { onBehalfOf: HUMAN })).toMatchObject({
			outcome: "accepted",
		});
		expect(auditOf(root, "ITEM_CREATED")?.details).not.toHaveProperty("onBehalfOf");
	});
});

describe("AC11 — publishing requires the signature", () => {
	function draft(root: string, workflowId: string) {
		const created = createWorkflowDraft(root, workflowId, HUMAN);
		const content = structuredClone(created.content);
		content.stages[0] = {
			...content.stages[0],
			id: "rascunho",
			actions: { delete: { actors: ["agent"] } },
		};
		return updateWorkflowDraft(root, workflowId, {
			expectedRevision: created.revision,
			actor: HUMAN,
			content,
		});
	}

	it("without proof the publication is refused with SIGNED_OPERATION_REQUIRED and nothing is published", () => {
		const { root, workflowId } = workspace(flow());
		const next = draft(root, workflowId);
		expect(() =>
			publishWorkflowDraft(root, workflowId, {
				expectedRevision: next.revision,
				actor: HUMAN,
				reason: "Sem prova",
			}),
		).toThrow("SIGNED_OPERATION_REQUIRED");
		expect(listWorkflowVersions(root, workflowId)).toHaveLength(1);
	});

	it("a proof binds the content: another content is refused", () => {
		const { root, workflowId } = workspace(flow());
		const next = draft(root, workflowId);
		const proof = signLocalOperation(
			root,
			HUMAN,
			"workflow.publish",
			workflowPublicationDetails({ ...next.content, name: "Outro" }, "Publicar"),
		);
		expect(() =>
			publishWorkflowDraft(root, workflowId, {
				expectedRevision: next.revision,
				actor: HUMAN,
				reason: "Publicar",
				proof,
			}),
		).toThrow("SIGNED_OPERATION_INVALID");
		expect(listWorkflowVersions(root, workflowId)).toHaveLength(1);
	});

	it("flow workflow publish asks for presence at the terminal and refuses inside an agent", async () => {
		const { root, workflowId } = workspace(flow());
		const next = draft(root, workflowId);
		setHumanPresenceConfirmerForTests(async () => "AGENT_RUNTIME");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		await workflowPublishCommand(root, workflowId, HUMAN, next.revision, "Dentro de um agente");
		expect(listWorkflowVersions(root, workflowId)).toHaveLength(1);
		expect(process.exitCode).toBe(1);
		const confirmer = vi.fn(async () => null);
		setHumanPresenceConfirmerForTests(confirmer);
		await workflowPublishCommand(root, workflowId, HUMAN, next.revision, "Humano presente");
		expect(confirmer).toHaveBeenCalledTimes(1);
		expect(listWorkflowVersions(root, workflowId)).toHaveLength(2);
	});
});
