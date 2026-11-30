/**
 * ITEM-90: an `mcp:<client>` actor is the same role from the claim to the
 * handoff. The claim resolves it from the stage roles; every later operation
 * used to look only at `runtimeBindings`, so in a workspace without bindings an
 * agent that works through MCP could claim and then do nothing else.
 */
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { claimOperation, completeAcOperation } from "./service.js";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type ToolText = { content: Array<{ text?: string }> };
type Result = {
	outcome?: string;
	reasonCode?: string;
	revision?: string;
	item?: { claimedBy?: string };
};

/** An MCP session of a client called `claude-code` over a workspace with no runtimeBindings. */
async function mcpSession<T>(
	use: (
		call: (tool: string, args: Record<string, unknown>) => Promise<Result>,
		root: string,
	) => Promise<T>,
	root = createBenchFixture(),
): Promise<T> {
	roots.push(root);
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call = async (tool: string, args: Record<string, unknown>): Promise<Result> =>
		JSON.parse(
			((await client.callTool({ name: tool, arguments: args })) as ToolText).content[0]
				?.text ?? "{}",
		);
	try {
		return await use(call, root);
	} finally {
		await client.close();
		await server.close();
	}
}

const revisionOf = async (
	call: (tool: string, args: Record<string, unknown>) => Promise<Result>,
	itemId: string,
) => (await call("get_direction", { itemId })).revision as string;

describe("the MCP actor is one role through the item's life (ITEM-90)", () => {
	it("AC1: after a claim, evidence, events and AC completion are accepted and the handoff goes through", async () => {
		await mcpSession(async (call) => {
			const base = {
				itemId: FIXTURE_ITEM_ID,
				executorId: "claude-code",
				reason: "mcp actor flow",
			};
			const claim = await call("claim", {
				...base,
				capability: "write_code",
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(claim.outcome, "claim").toBe("accepted");

			const steps: Array<[string, Record<string, unknown>]> = [
				["execution_event", { status: "started" }],
				[
					"submit_evidence",
					{ evidence: [{ kind: "command", value: "npm test", source: "vitest" }] },
				],
				["validate", {}],
				["complete_ac", { acId: "AC1", evidence: ["ac1 evidence"] }],
				["complete_ac", { acId: "AC2", evidence: ["ac2 evidence"] }],
				["request_handoff", { to: "reviewer", summary: "done", evidence: ["ok"] }],
			];
			const outcomes: string[] = [];
			for (const [tool, extra] of steps) {
				const result = await call(tool, {
					...base,
					...extra,
					expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
				});
				outcomes.push(`${tool}:${result.outcome}/${result.reasonCode}`);
				expect(
					result.reasonCode,
					`${tool} was refused for the actor: ${outcomes.join(", ")}`,
				).not.toBe("CLAIM_REQUIRED");
				expect(result.outcome, outcomes.join(", ")).toBe("accepted");
			}
		});
	}, 120_000);

	it("AC1: security_review and request_rework are not refused for the actor either", async () => {
		await mcpSession(async (call) => {
			const base = {
				itemId: FIXTURE_ITEM_ID,
				executorId: "claude-code",
				reason: "mcp actor flow",
			};
			await call("claim", {
				...base,
				capability: "write_code",
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			const review = await call("security_review", {
				...base,
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(review.reasonCode).not.toBe("CLAIM_REQUIRED");
			const rework = await call("request_rework", {
				itemId: FIXTURE_ITEM_ID,
				reason: "x",
				acceptanceCriteria: [],
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(rework.reasonCode).not.toBe("CLAIM_REQUIRED");
		});
	}, 120_000);

	it("AC1: request_passage works for the claim holder once the ACs are done", async () => {
		await mcpSession(async (call) => {
			const base = {
				itemId: FIXTURE_ITEM_ID,
				executorId: "claude-code",
				reason: "mcp actor flow",
			};
			await call("claim", {
				...base,
				capability: "write_code",
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			for (const acId of ["AC1", "AC2"]) {
				const done = await call("complete_ac", {
					...base,
					acId,
					evidence: ["ok"],
					expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
				});
				expect(done.outcome, acId).toBe("accepted");
			}
			const passage = await call("request_passage", {
				...base,
				targetStageId: "review",
				to: "reviewer",
				summary: "done",
				evidence: ["ok"],
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(passage.reasonCode).not.toBe("CLAIM_REQUIRED");
			expect(passage.outcome).toBe("accepted");
		});
	}, 120_000);

	it("AC3: the role the claim wrote is the one the later operations accept", async () => {
		await mcpSession(async (call, root) => {
			const base = {
				itemId: FIXTURE_ITEM_ID,
				executorId: "claude-code",
				reason: "mcp actor flow",
			};
			await call("claim", {
				...base,
				capability: "write_code",
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			const held = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			expect(held.item?.claimedBy).toBe("implementer");
			const done = await call("complete_ac", {
				...base,
				acId: "AC1",
				evidence: ["ok"],
				expectedRevision: held.revision,
			});
			expect(done.outcome).toBe("accepted");
			// the same role through the CLI path, with an explicit actor, agrees
			const viaCli = completeAcOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC2",
				actor: "implementer",
				executorId: "claude-code",
				evidence: ["ok"],
				reason: "cli agrees",
				expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID })
					.revision,
			});
			expect(viaCli.outcome).toBe("accepted");
		});
	}, 120_000);

	it("AC5: another executor, another role and an expired claim are still refused", async () => {
		await mcpSession(async (call, root) => {
			const base = { itemId: FIXTURE_ITEM_ID, reason: "mcp actor flow" };
			await call("claim", {
				...base,
				executorId: "claude-code",
				capability: "write_code",
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});

			const otherExecutor = await call("complete_ac", {
				...base,
				executorId: "someone-else",
				acId: "AC1",
				evidence: ["ok"],
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(otherExecutor.reasonCode, "another executor").toBe("CLAIM_REQUIRED");

			const otherRole = completeAcOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC1",
				actor: "reviewer",
				executorId: "claude-code",
				evidence: ["ok"],
				reason: "wrong role",
				expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID })
					.revision,
			});
			expect(otherRole.reasonCode, "a role that does not hold the claim").toBe(
				"CLAIM_REQUIRED",
			);

			const unclaimed = await call("complete_ac", {
				itemId: FIXTURE_REFUSAL_ITEM_ID,
				executorId: "claude-code",
				reason: "x",
				acId: "AC1",
				evidence: ["ok"],
				expectedRevision: await revisionOf(call, FIXTURE_REFUSAL_ITEM_ID),
			});
			expect(unclaimed.reasonCode, "an item nobody claimed").toBe("CLAIM_REQUIRED");

			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 5 * 60 * 60_000);
			const expired = await call("complete_ac", {
				...base,
				executorId: "claude-code",
				acId: "AC1",
				evidence: ["ok"],
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
			});
			expect(expired.reasonCode, "a claim past its lease").toBe("CLAIM_EXPIRED");
		});
	}, 120_000);
});

describe("claim by an MCP actor through the domain keeps recording who asked", () => {
	it("the Run keeps the MCP client as identity and the role as actor", async () => {
		const root = createBenchFixture();
		roots.push(root);
		const claim = await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "mcp:claude-code",
			executorId: "claude-code",
			capability: "write_code",
			ttlMinutes: 60,
			expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
			reason: "identity",
		});
		expect(claim.outcome).toBe("accepted");
		const { readExecutionRuns } = await import("../execution-runs/store.js");
		const run = readExecutionRuns(root).runs.find(
			(candidate) => candidate.itemId === FIXTURE_ITEM_ID,
		);
		expect(run?.binding.actorId).toBe("implementer");
		expect(run?.binding.identityId).toBe("mcp:claude-code");
	});
});
