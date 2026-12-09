/**
 * ITEM-73 (spec motor-sem-nomes-de-estagio): the engine reasons only about what
 * the workflow declares. These run the real operations against a workspace whose
 * stages have none of the template's ids and that has an extra stage in each zone.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgents } from "../agents/service.js";
import { resolveDirection } from "../agent-direction/service.js";
import { doctor } from "../commands/doctor.js";
import { isDoneStage, isPreparationStage, lastFlowStage } from "../flow-definition/stage-kinds.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { buildSpecCatalog } from "../spec-catalog/service.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { createRenamedWorkspace, RENAMED, RENAMED_ITEM_ID } from "../test/renamed-workspace.js";
import { detectStageDivergence, WORKFLOW_STAGES_DIVERGED } from "../workspace/stage-divergence.js";
import { missingSpecLinkDetector } from "../diagnostics/detectors/missing-spec-link.js";
import { fixtureDir } from "../test/workspace-fixture.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(options: { itemStage?: string } = {}): string {
	const root = createRenamedWorkspace(options);
	roots.push(root);
	return root;
}

// biome-ignore lint/suspicious/noExplicitAny: the test reads tool answers as JSON
type Json = Record<string, any>;
type ToolText = { content: Array<{ text?: string }> };
type Call = (tool: string, args?: Record<string, unknown>) => Promise<Json>;

async function withMcp<T>(root: string, use: (call: Call) => Promise<T>): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call: Call = async (tool, args = {}) =>
		JSON.parse(((await client.callTool({ name: tool, arguments: args })) as ToolText).content[0]?.text ?? "{}");
	try {
		return await use(call);
	} finally {
		await client.close();
		await server.close();
	}
}

const revisionOf = async (call: Call, itemId = RENAMED_ITEM_ID) => (await call("get_direction", { itemId })).revision as string;

async function claim(call: Call, capability: string, executorId = "claude-code:aaaaaaaa"): Promise<Json> {
	return call("claim", { itemId: RENAMED_ITEM_ID, executorId, capability, expectedRevision: await revisionOf(call), reason: "renamed claim" });
}

async function pass(call: Call, targetStageId: string, to: string, executorId = "claude-code:aaaaaaaa"): Promise<Json> {
	return call("request_passage", {
		itemId: RENAMED_ITEM_ID,
		targetStageId,
		to,
		executorId,
		summary: `para ${targetStageId}`,
		evidence: ["npm test"],
		expectedRevision: await revisionOf(call),
		reason: `renamed passage to ${targetStageId}`,
	});
}

async function finishAcs(call: Call): Promise<void> {
	for (const acId of ["AC1", "AC2"]) {
		const done = await call("complete_ac", {
			itemId: RENAMED_ITEM_ID,
			acId,
			executorId: "claude-code:aaaaaaaa",
			expectedRevision: await revisionOf(call),
			evidence: [`${acId} ok`],
			reason: `renamed ${acId}`,
		});
		expect(done.outcome, `${acId}: ${done.reason}`).toBe("accepted");
	}
}

describe("AC5 — the operations work in a workspace where every stage was renamed", () => {
	it("an item goes from the work stage, through review and an extra flow stage, to the end", async () => {
		const root = workspace();
		const direction = resolveDirection(root, { itemId: RENAMED_ITEM_ID });
		expect(direction.item?.stage).toBe(RENAMED.work);
		expect(direction.roleIds).toEqual(["implementer"]);

		await withMcp(root, async (call) => {
			// Without a claim, the refusal knows the capability of the work from the role that staffs the stage.
			const refused = await call("complete_ac", {
				itemId: RENAMED_ITEM_ID,
				acId: "AC1",
				executorId: "claude-code:aaaaaaaa",
				expectedRevision: await revisionOf(call),
				evidence: ["x"],
				reason: "sem claim",
			});
			expect(refused.outcome).toBe("rejected");
			if (refused.nextCommand) expect(refused.nextCommand).toContain("--capability write_code");

			expect((await claim(call, "write_code")).outcome).toBe("accepted");
			await finishAcs(call);
			const toReview = await pass(call, RENAMED.review, "reviewer");
			expect(toReview.outcome, `toReview: ${toReview.reason}`).toBe("accepted");
			expect(resolveDirection(root, { itemId: RENAMED_ITEM_ID }).item?.stage).toBe(RENAMED.review);

			// The reviewer takes it, sends it through the extra stage of the same zone and to the end.
			expect((await claim(call, "review_code", "codex:bbbbbbbb")).outcome).toBe("accepted");
			const toExtra = await pass(call, RENAMED.extraFlow, "reviewer", "codex:bbbbbbbb");
			expect(toExtra.outcome, toExtra.reason).toBe("accepted");
			// A passage releases the claim: the next stage is taken again.
			expect((await claim(call, "review_code", "codex:bbbbbbbb")).outcome).toBe("accepted");
			const toEnd = await pass(call, RENAMED.end, "reviewer", "codex:bbbbbbbb");
			expect(toEnd.outcome, toEnd.reason).toBe("accepted");
		});

		const workflow = loadWorkflow(root);
		expect(workflow?.items[0]?.stage).toBe(RENAMED.end);
		// The end of the flow is a zone: the catalog sees a completed item, whatever the stage is called.
		const catalog = buildSpecCatalog(root, workflow);
		expect(catalog.items.find((item) => item.id === RENAMED_ITEM_ID)?.status).toBe("completed");
	});
});

describe("AC3 — default personas follow the workflow, not a name in the code", () => {
	it("a new registry binds each role to the stages that staff it", () => {
		const root = workspace();
		const workflow = loadWorkflow(root);
		const agents = loadAgents(root, workflow ?? undefined).agents;
		const bindings = Object.fromEntries(agents.map((agent) => [agent.id, agent.stageBindings]));
		expect(bindings.implementer).toEqual([RENAMED.work]);
		expect([...(bindings.reviewer ?? [])].sort()).toEqual([RENAMED.extraFlow, RENAMED.review, RENAMED.end, RENAMED.extraEnd].sort());
	});

	it("a registry saved with the old factory bindings is rebound to the renamed stages", () => {
		const root = workspace();
		writeFileSync(
			join(fixtureDir(root), "agents.json"),
			JSON.stringify({
				version: "1",
				updatedAt: "2026-07-04T00:00:00.000Z",
				agents: [
					{ id: "implementer", role: "implementer", displayName: "Implementador", avatar: { type: "emoji", value: "🛠️" }, color: "x", skills: [], status: "offline", stageBindings: ["code"], adapterHints: {} },
					{ id: "reviewer", role: "reviewer", displayName: "Revisor", avatar: { type: "emoji", value: "🔍" }, color: "x", skills: [], status: "offline", stageBindings: ["review"], adapterHints: {} },
				],
			}),
		);
		const agents = loadAgents(root, loadWorkflow(root) ?? undefined).agents;
		expect(agents.find((agent) => agent.id === "implementer")?.stageBindings).toEqual([RENAMED.work]);
		expect(agents.find((agent) => agent.id === "reviewer")?.stageBindings).toContain(RENAMED.review);
	});

	it("a persona the owner customized keeps its own bindings", () => {
		const root = workspace();
		writeFileSync(
			join(fixtureDir(root), "agents.json"),
			JSON.stringify({
				version: "1",
				updatedAt: "2026-07-04T00:00:00.000Z",
				agents: [{ id: "implementer", role: "implementer", displayName: "Implementador", avatar: { type: "emoji", value: "🛠️" }, color: "x", skills: [], status: "offline", stageBindings: [RENAMED.extraFlow], adapterHints: {} }],
			}),
		);
		const agents = loadAgents(root, loadWorkflow(root) ?? undefined).agents;
		expect(agents.find((agent) => agent.id === "implementer")?.stageBindings).toEqual([RENAMED.extraFlow]);
	});
});

describe("AC4 — only the published version counts", () => {
	function mangleCopy(root: string): void {
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8")) as { stages: Array<Record<string, unknown>> };
		workflow.stages = [
			{ id: "qualquer-coisa", name: "Qualquer coisa", order: 0, zone: "done" },
			{ id: "outra", name: "Outra", order: 1, zone: "preparation" },
		];
		writeFileSync(path, JSON.stringify(workflow, null, 2));
	}

	it("rewriting the copy of the stages changes neither the direction nor an operation", async () => {
		const root = workspace();
		const before = resolveDirection(root, { itemId: RENAMED_ITEM_ID });
		mangleCopy(root);
		const after = resolveDirection(root, { itemId: RENAMED_ITEM_ID });
		expect(after.revision).toBe(before.revision);
		expect(after.item?.stage).toBe(RENAMED.work);
		expect(after.roleIds).toEqual(before.roleIds);
		await withMcp(root, async (call) => {
			expect((await claim(call, "write_code")).outcome).toBe("accepted");
			await finishAcs(call);
			const toReview = await pass(call, RENAMED.review, "reviewer");
			expect(toReview.outcome, toReview.reason).toBe("accepted");
		});
	});

	it("letra doctor reports the divergence and still says the workspace is fine", () => {
		const root = workspace();
		expect(detectStageDivergence(root)).toBeNull();
		expect(divergenceWarnings(doctor(root))).toEqual([]);
		mangleCopy(root);
		const divergence = detectStageDivergence(root);
		expect(divergence?.code).toBe(WORKFLOW_STAGES_DIVERGED);
		expect(divergence?.onlyInPublished).toContain(RENAMED.work);
		expect(divergence?.onlyInCopy).toContain("qualquer-coisa");
		const report = doctor(root);
		expect(divergenceWarnings(report)).toEqual([WORKFLOW_STAGES_DIVERGED]);
		expect(report.ok).toBe(true);
	});
});

// ITEM-101 adds GOVERNANCE_NOT_FILLED to the doctor warnings; this suite is about the divergence one.
const divergenceWarnings = (report: ReturnType<typeof doctor>) =>
	report.warnings.map((warning) => warning.code).filter((code) => code === WORKFLOW_STAGES_DIVERGED);

describe("AC6 — the kind of a stage is its zone", () => {
	const stages = [
		{ id: "triagem", zone: "preparation", order: 0 },
		{ id: "fazer", zone: "flow", order: 1 },
		{ id: "revisar", zone: "flow", order: 2 },
		{ id: "entregue", zone: "done", order: 3 },
		{ id: "arquivo", zone: "done", order: 4 },
	];

	it("done, preparation and the stage before the end follow the zones", () => {
		expect(stages.filter((stage) => isDoneStage(stage)).map((stage) => stage.id)).toEqual(["entregue", "arquivo"]);
		expect(stages.filter((stage) => isPreparationStage(stage, stages)).map((stage) => stage.id)).toEqual(["triagem"]);
		expect(lastFlowStage(stages)?.id).toBe("revisar");
	});

	it("a stage called backlog or done that declares another zone is not treated as one", () => {
		const trick = [
			{ id: "backlog", zone: "flow", order: 0 },
			{ id: "done", zone: "preparation", order: 1 },
		];
		expect(isDoneStage(trick[1])).toBe(false);
		expect(isPreparationStage(trick[0], trick)).toBe(false);
		expect(isPreparationStage(trick[1], trick)).toBe(true);
	});

	it("a legacy stage with no zone is the entry of the flow only when it comes first", () => {
		const legacy = [{ id: "a", order: 0 }, { id: "b", order: 1 }];
		expect(isPreparationStage(legacy[0], legacy)).toBe(true);
		expect(isPreparationStage(legacy[1], legacy)).toBe(false);
	});

	it("a final stage is done even without a zone", () => {
		expect(isDoneStage({ id: "x", final: true })).toBe(true);
	});

	it("the missing-spec-link detector skips an item in a preparation stage with another name", async () => {
		const root = workspace({ itemStage: RENAMED.entry });
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8")) as { items: Array<Record<string, unknown>> };
		delete workflow.items[0]?.spec;
		writeFileSync(path, JSON.stringify(workflow, null, 2));
		mkdirSync(join(fixtureDir(root), "specs"), { recursive: true });
		const results = await missingSpecLinkDetector.run(root);
		expect(results.filter((result) => result.id.startsWith("missing-spec-link_ITEM-1"))).toEqual([]);
	});
});
