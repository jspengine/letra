/**
 * ITEM-71 (spec proximo-trabalho): `next_work` hands out one item of the caller's role,
 * chosen by the rule the workflow declares, with the claim, in one request.
 */
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { leanDirection } from "../agent-direction/lean.js";
import { resolveDirection } from "../agent-direction/service.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { nextWorkOperation, type NextWorkResult } from "../domain-operations/service.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { createQueueWorkspace, QUEUE, type QueueOptions } from "../test/queue-workspace.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(options: QueueOptions): string {
	const root = createQueueWorkspace(options);
	roots.push(root);
	return root;
}

const ask = (root: string, executorId: string, role = "implementer", extra: Partial<Parameters<typeof nextWorkOperation>[1]> = {}): Promise<NextWorkResult> =>
	nextWorkOperation(root, { role, executorId, ...extra });

const itemOf = (root: string, id: string) => loadWorkflow(root)?.items.find((item) => item.id === id);

describe("AC2 — one item per request, the lowest rank", () => {
	it("with three eligible items, hands out the smallest rank, claimed by the actor, with the item's direction", async () => {
		const root = workspace({
			items: [
				{ id: "ITEM-1", stage: QUEUE.work, rank: 3 },
				{ id: "ITEM-2", stage: QUEUE.work, rank: 1 },
				{ id: "ITEM-3", stage: QUEUE.work, rank: 2 },
			],
		});
		const result = await ask(root, "claude-code:aaaaaaaa");
		expect(result.outcome, result.reason).toBe("accepted");
		expect(result.work).toMatchObject({ itemId: "ITEM-2", stage: QUEUE.work });
		expect(itemOf(root, "ITEM-2")).toMatchObject({ claimedBy: "implementer", claimExecutorId: "claude-code:aaaaaaaa" });
		expect(itemOf(root, "ITEM-1")?.claimedBy).toBeUndefined();
		expect(itemOf(root, "ITEM-3")?.claimedBy).toBeUndefined();
		expect(result.nextDirection.item?.id).toBe("ITEM-2");
		// The revision it returns is the one the item query returns next (ITEM-40).
		expect(result.afterRevision).toBe(resolveFallbackDirection(root, { itemId: "ITEM-2" }).revision);
		// A second request gets the next one, never the same item.
		const second = await ask(root, "codex:bbbbbbbb");
		expect(second.work?.itemId).toBe("ITEM-3");
	});
});

describe("AC3 — a race", () => {
	it("two agents of the same role asking at once receive different items", async () => {
		const root = workspace({
			items: [
				{ id: "ITEM-1", stage: QUEUE.work, rank: 1 },
				{ id: "ITEM-2", stage: QUEUE.work, rank: 2 },
			],
		});
		const [a, b] = await Promise.all([ask(root, "claude-code:aaaaaaaa"), ask(root, "codex:bbbbbbbb")]);
		expect([a.outcome, b.outcome], `${a.reason} | ${b.reason}`).toEqual(["accepted", "accepted"]);
		expect(new Set([a.work?.itemId, b.work?.itemId]).size).toBe(2);
		const claimed = loadWorkflow(root)?.items.filter((item) => item.claimedBy) ?? [];
		expect(claimed).toHaveLength(2);
	});

	it("with one item for two askers, exactly one gets it", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work, rank: 1 }] });
		const [a, b] = await Promise.all([ask(root, "claude-code:aaaaaaaa"), ask(root, "codex:bbbbbbbb")]);
		expect([a.outcome, b.outcome].filter((outcome) => outcome === "accepted")).toHaveLength(1);
		const loser = a.outcome === "accepted" ? b : a;
		expect(loser.reasonCode).toMatch(/NO_ELIGIBLE_WORK|CLAIM_CONFLICT/);
	});
});

describe("AC4 — pulls from the ready queue", () => {
	it("moves the item to the first flow stage and claims it in the same request", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.ready, rank: 1 }] });
		const result = await ask(root, "claude-code:aaaaaaaa");
		expect(result.outcome, result.reason).toBe("accepted");
		expect(result.work).toMatchObject({ itemId: "ITEM-1", stage: QUEUE.work, pulledFrom: QUEUE.ready });
		expect(itemOf(root, "ITEM-1")).toMatchObject({ stage: QUEUE.work, claimedBy: "implementer" });
	});

	it("an item left in ready by a failed claim goes back, never sits unowned in the stage", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.ready, rank: 1 }] });
		// A capability the role does not have makes the claim refuse after the pull.
		const result = await ask(root, "claude-code:aaaaaaaa", "implementer", { capability: "review_code" });
		expect(result.outcome).toBe("rejected");
		expect(itemOf(root, "ITEM-1")).toMatchObject({ stage: QUEUE.ready });
		expect(itemOf(root, "ITEM-1")?.claimedBy).toBeUndefined();
	});
});

describe("AC5 — WIP", () => {
	it("with the stage full, refuses with WIP_LIMIT_REACHED, naming the limit and the occupants", async () => {
		const root = workspace({
			wip: 1,
			items: [
				{ id: "ITEM-1", stage: QUEUE.work, claimedBy: "implementer", claimExecutorId: "other", claimExpiresAt: new Date(Date.now() + 3_600_000).toISOString() },
				{ id: "ITEM-2", stage: QUEUE.ready, rank: 1 },
			],
		});
		const result = await ask(root, "claude-code:aaaaaaaa");
		expect(result.outcome).toBe("rejected");
		expect(result.reasonCode).toBe("WIP_LIMIT_REACHED");
		expect(result.reason).toContain("(1)");
		expect(result.reason).toContain("ITEM-1");
		expect(result.blocked?.wip[0]).toMatchObject({ stageId: QUEUE.work, limit: 1, occupants: ["ITEM-1"], waiting: ["ITEM-2"] });
		expect(itemOf(root, "ITEM-2")?.stage).toBe(QUEUE.ready);
	});

	it("with room, pulls", async () => {
		const root = workspace({ wip: 2, items: [{ id: "ITEM-1", stage: QUEUE.work, claimedBy: "implementer", claimExecutorId: "other", claimExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }, { id: "ITEM-2", stage: QUEUE.ready }] });
		expect((await ask(root, "claude-code:aaaaaaaa")).work?.itemId).toBe("ITEM-2");
	});
});

describe("AC6 — no work", () => {
	it("an empty queue says so", async () => {
		const root = workspace({ items: [] });
		const result = await ask(root, "claude-code:aaaaaaaa");
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "NO_ELIGIBLE_WORK" });
		expect(result.reason).toContain("fila está vazia");
	});

	it("everything claimed, or waiting on a dependency, says which", async () => {
		const live = new Date(Date.now() + 3_600_000).toISOString();
		const root = workspace({
			items: [
				{ id: "ITEM-1", stage: QUEUE.work, claimedBy: "implementer", claimExecutorId: "other", claimExpiresAt: live },
				{ id: "ITEM-2", stage: QUEUE.work, dependsOn: ["ITEM-3"] },
				{ id: "ITEM-3", stage: QUEUE.review, claimedBy: "reviewer", claimExecutorId: "other", claimExpiresAt: live },
			],
		});
		const result = await ask(root, "claude-code:aaaaaaaa");
		expect(result.reasonCode).toBe("NO_ELIGIBLE_WORK");
		expect(result.reason).toContain("claim vigente: ITEM-1");
		expect(result.reason).toContain("dependências pendentes: ITEM-2");
		expect(result.blocked).toMatchObject({ claimed: ["ITEM-1"], dependencies: ["ITEM-2"] });
	});

	it("a dependency that is done no longer blocks", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work, dependsOn: ["ITEM-2"] }, { id: "ITEM-2", stage: QUEUE.done }] });
		expect((await ask(root, "claude-code:aaaaaaaa")).work?.itemId).toBe("ITEM-1");
	});

	it("an expired claim does not hold the item", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work, claimedBy: "implementer", claimExecutorId: "gone", claimExpiresAt: new Date(Date.now() - 60_000).toISOString() }] });
		expect((await ask(root, "claude-code:aaaaaaaa")).work?.itemId).toBe("ITEM-1");
	});
});

describe("AC7 — the order rules", () => {
	const items = (overrides: Array<Record<string, unknown>>) => overrides.map((entry, index) => ({ id: `ITEM-${index + 1}`, stage: QUEUE.work, ...entry }));

	it("rank (the default): the smaller rank first, an item with no rank after the ranked ones", async () => {
		const root = workspace({ items: items([{ rank: 5 }, {}, { rank: 2 }]) });
		expect((await ask(root, "e1")).work?.itemId).toBe("ITEM-3");
		expect((await ask(root, "e2")).work?.itemId).toBe("ITEM-1");
		expect((await ask(root, "e3")).work?.itemId).toBe("ITEM-2");
	});

	it("fifo: by arrival at the stage, whatever the rank", async () => {
		const root = workspace({
			order: "fifo",
			items: items([
				{ rank: 1, stageEnteredAt: "2026-07-04T10:00:00.000Z" },
				{ rank: 9, stageEnteredAt: "2026-07-04T08:00:00.000Z" },
				{ rank: 5, stageEnteredAt: "2026-07-04T09:00:00.000Z" },
			]),
		});
		expect((await ask(root, "e1")).work?.itemId).toBe("ITEM-2");
		expect((await ask(root, "e2")).work?.itemId).toBe("ITEM-3");
	});

	it("downstream-first: an actor of two roles takes the stage nearest to done first", async () => {
		const root = workspace({
			order: "downstream-first",
			reviewOrder: "downstream-first",
			items: [
				{ id: "ITEM-1", stage: QUEUE.work, rank: 1 },
				{ id: "ITEM-2", stage: QUEUE.review, rank: 9 },
			],
		});
		const first = await ask(root, "claude-code:aaaaaaaa", "implementer", { roles: ["reviewer"] });
		expect(first.outcome, first.reason).toBe("accepted");
		expect(first.work).toMatchObject({ itemId: "ITEM-2", stage: QUEUE.review });
		const second = await ask(root, "claude-code:aaaaaaaa", "implementer", { roles: ["reviewer"] });
		expect(second.work?.itemId).toBe("ITEM-1");
	});
});

describe("AC8 — the workspace direction points to the next work", () => {
	it("with eligible items and no target, the direction names the command, and its revision is untouched", () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work }, { id: "ITEM-2", stage: QUEUE.review }] });
		const direction = resolveDirection(root, {});
		expect(direction.item ?? null).toBeNull();
		const lean = leanDirection(direction, root);
		expect(lean.nextWork).toMatchObject({ roles: ["implementer", "reviewer"] });
		expect(lean.nextWork?.nextCommand).toMatch(/^letra work next --role implementer --executor /);
		expect(lean.revision).toBe(direction.revision);
	});

	it("with an executor on the session, the command carries it", () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work }] });
		const direction = { ...resolveDirection(root, {}), executor: "claude-code:aaaaaaaa" };
		expect(leanDirection(direction, root).nextWork?.nextCommand).toContain("--executor claude-code:aaaaaaaa");
	});

	it("with nothing eligible, says nothing", () => {
		const root = workspace({ items: [] });
		expect(leanDirection(resolveDirection(root, {}), root).nextWork).toBeUndefined();
	});

	it("an item direction carries no hint", () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work }] });
		expect(leanDirection(resolveDirection(root, { itemId: "ITEM-1" }), root).nextWork).toBeUndefined();
	});
});

describe("AC9 — a role no stage staffs", () => {
	it("refuses with ROLE_NOT_ALLOWED and the right command, and claims nothing", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.work }] });
		const result = await ask(root, "claude-code:aaaaaaaa", "ghost");
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ROLE_NOT_ALLOWED" });
		expect(result.nextCommand).toMatch(/^letra work next --role (implementer|reviewer) --executor claude-code:aaaaaaaa$/);
		expect(itemOf(root, "ITEM-1")?.claimedBy).toBeUndefined();
	});
});

describe("CLI and MCP answer the same envelope", () => {
	it("the MCP tool next_work hands out the item and reports it in the compact form", async () => {
		const root = workspace({ items: [{ id: "ITEM-1", stage: QUEUE.ready, rank: 1 }] });
		const server = createLetraMcpServer(root, { profile: "agent" });
		const client = new Client({ name: "claude-code", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const listed = await client.listTools();
			expect(listed.tools.map((tool) => tool.name)).toContain("next_work");
			const answer = (await client.callTool({ name: "next_work", arguments: { role: "implementer", executorId: "claude-code:aaaaaaaa" } })) as { content: Array<{ text?: string }> };
			const body = JSON.parse(answer.content[0]?.text ?? "{}") as Record<string, unknown>;
			expect(body).toMatchObject({ outcome: "accepted", work: { itemId: "ITEM-1", pulledFrom: QUEUE.ready } });
			for (const field of ["outcome", "reasonCode", "reason", "auditId", "beforeRevision", "afterRevision"]) expect(body, field).toHaveProperty(field);
		} finally {
			await client.close();
			await server.close();
		}
	});
});
