/**
 * ITEM-40 AC2-AC6: one revision, whatever the surface. CLI, MCP tool, MCP
 * resource and the operations themselves answer with the revision of the same
 * direction; the channel (mode, scope, warnings) is never part of it.
 */
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { resolveAgentDirection, resolveDirection } from "../agent-direction/service.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { withDirectionScope } from "../commands/direction.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { createLetraMcpServer } from "../mcp/server.js";
import {
	claimOperation,
	directionForOperation,
	linkItemSpecOperation,
	updateItemOperation,
} from "./service.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fixture whose primary item is claimed, so it has an active Run. */
async function claimedFixture(): Promise<{ root: string; runId: string }> {
	const root = createBenchFixture();
	roots.push(root);
	const claim = await claimOperation(root, {
		itemId: FIXTURE_ITEM_ID,
		actor: "implementer",
		executorId: "bench",
		capability: "write_code",
		ttlMinutes: 60,
		expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
		reason: "surfaces: claim",
	});
	expect(claim.outcome).toBe("accepted");
	const runId = readExecutionRuns(root).runs.find((run) => run.itemId === FIXTURE_ITEM_ID)?.id;
	if (!runId) throw new Error("the claim created no Run");
	return { root, runId };
}

async function withMcp<T>(root: string, use: (client: Client) => Promise<T>): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "full" });
	const client = new Client({ name: "surfaces-test", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		return await use(client);
	} finally {
		await client.close();
		await server.close();
	}
}

type ToolResult = { content: Array<{ text?: string }> };
const toolJson = (result: unknown) =>
	JSON.parse((result as ToolResult).content[0]?.text ?? "{}") as Record<string, unknown> & {
		revision: string;
		mode: string;
		assignment?: { status: string; runId?: string };
		direction?: { revision: string };
	};

describe("one revision on every surface (ITEM-40)", () => {
	it("AC2: update_item returns the revision the next operation compares", async () => {
		const { root, runId } = await claimedFixture();
		const updated = await updateItemOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			description: "Primary benchmark item (edited)",
			actor: "implementer",
			expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
			reason: "surfaces: update",
		});
		expect(updated.outcome).toBe("accepted");
		const chained = await linkItemSpecOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			specId: "bench-refusal",
			runId,
			executorId: "bench",
			actor: "implementer",
			expectedRevision: updated.afterRevision,
			reason: "surfaces: chain after update",
		});
		expect(chained.reasonCode).not.toBe("DIRECTION_STALE");
		expect(chained.outcome).toBe("accepted");
	}, 60_000);

	it("AC3: link_item_spec refuses another executor cleanly instead of throwing", async () => {
		const { root, runId } = await claimedFixture();
		const result = await linkItemSpecOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			specId: "bench-refusal",
			runId,
			executorId: "some-other-executor",
			actor: "implementer",
			expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
			reason: "surfaces: wrong executor",
		});
		expect(result.outcome).toBe("rejected");
		expect(result.reasonCode).not.toBe("DIRECTION_STALE");
		expect(result.afterRevision).toBe(
			resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
		);
	}, 60_000);

	it("AC4: the MCP resource and get_context carry the revision and assignment of get_direction", async () => {
		const { root, runId } = await claimedFixture();
		await withMcp(root, async (client) => {
			const tool = toolJson(await client.callTool({ name: "get_direction", arguments: {} }));
			const resource = JSON.parse(
				(
					(await client.readResource({ uri: "letra://direction" })) as {
						contents: Array<{ text: string }>;
					}
				).contents[0]?.text ?? "{}",
			);
			const context = toolJson(await client.callTool({ name: "get_context", arguments: {} }));
			expect(tool.assignment).toEqual({ status: "assigned", runId });
			expect(resource.revision).toBe(tool.revision);
			expect(resource.assignment).toEqual(tool.assignment);
			expect((context.direction ?? context).revision).toBe(tool.revision);
		});
	}, 60_000);

	it("AC5: CLI and MCP get_direction agree on the revision for workspace, item and Run", async () => {
		const { root, runId } = await claimedFixture();
		await withMcp(root, async (client) => {
			for (const target of [{}, { itemId: FIXTURE_ITEM_ID }, { runId }]) {
				const cli = withDirectionScope(
					resolveFallbackDirection(root, target),
					(target as { itemId?: string }).itemId,
				);
				const mcp = toolJson(
					await client.callTool({ name: "get_direction", arguments: target }),
				);
				expect(cli.mode, "the channel really differs").toBe("degraded");
				expect(mcp.mode).toBe("active");
				expect(cli.revision, JSON.stringify(target)).toBe(mcp.revision);
			}
		});
	}, 60_000);

	it("AC5: a channel warning does not move the revision", async () => {
		const { root } = await claimedFixture();
		const canonical = resolveDirection(root, {});
		const withChannel = withDirectionScope(resolveFallbackDirection(root, {}));
		expect(withChannel.warnings.length).toBeGreaterThan(canonical.warnings.length);
		expect(withChannel.scope).toBe("run");
		expect(withChannel.revision).toBe(canonical.revision);
	}, 60_000);

	it("AC6: --item and --run of an item with an active Run return the same revision", async () => {
		const { root, runId } = await claimedFixture();
		expect(resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision).toBe(
			resolveFallbackDirection(root, { runId }).revision,
		);
	}, 60_000);

	it("AC7: without an active Run the compared revisions are the ones the direction code already produced", () => {
		const root = createBenchFixture();
		roots.push(root);
		// No claim, so no Run: the item and the workspace are resolved by the same
		// functions as before this item; only which one an operation calls changed.
		expect(directionForOperation(root, { itemId: FIXTURE_ITEM_ID }).revision).toBe(
			resolveAgentDirection(root, FIXTURE_ITEM_ID).revision,
		);
		expect(directionForOperation(root, {}).revision).toBe(resolveDirection(root, {}).revision);
		expect(resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision).toBe(
			resolveAgentDirection(root, FIXTURE_ITEM_ID).revision,
		);
	});
});
