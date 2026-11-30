/**
 * ITEM-93 AC7: adapters without a hook (Codex) report real usage through the
 * optional `usage` of `execution_event`; it lands in `run.result` and in the
 * audit, and leaving it out changes nothing.
 */
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { parseUsageJson } from "../commands/operation.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { queryLog } from "../session-log.js";
import { claimOperation, recordExecutionEvent } from "./service.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const revision = (root: string) =>
	resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision;

async function claimed(): Promise<string> {
	const root = createBenchFixture();
	roots.push(root);
	const claim = await claimOperation(root, {
		itemId: FIXTURE_ITEM_ID,
		actor: "implementer",
		executorId: "codex",
		capability: "write_code",
		ttlMinutes: 60,
		expectedRevision: revision(root),
		reason: "usage claim",
	});
	expect(claim.outcome).toBe("accepted");
	return root;
}

const event = (root: string, status: "started" | "succeeded", usage?: unknown) =>
	recordExecutionEvent(root, {
		itemId: FIXTURE_ITEM_ID,
		status,
		actor: "implementer",
		executorId: "codex",
		expectedRevision: revision(root),
		reason: "usage event",
		...(usage === undefined ? {} : { usage: usage as never }),
	});

const auditEvents = (root: string) =>
	queryLog(root, { action: "agent_execution_event", all: true, debug: true });

describe("execution_event usage (AC7)", () => {
	const usage = {
		inputTokens: 1200,
		outputTokens: 340,
		cacheReadTokens: 9000,
		cacheCreationTokens: 50,
		model: "codex-test",
	};

	it("stores usage in run.result and in the audit when the event ends the run", async () => {
		const root = await claimed();
		const result = await event(root, "succeeded", usage);
		expect(result.outcome).toBe("accepted");
		const run = readExecutionRuns(root).runs.find((entry) => entry.itemId === FIXTURE_ITEM_ID)!;
		expect((run.result as { usage?: unknown }).usage).toEqual(usage);
		expect(auditEvents(root)[0].details.usage).toEqual(usage);
	});

	it("keeps usage of a non-terminal event in the audit (the Run has no result yet)", async () => {
		const root = await claimed();
		await event(root, "started", usage);
		expect(auditEvents(root)[0].details.usage).toEqual(usage);
		const run = readExecutionRuns(root).runs.find((entry) => entry.itemId === FIXTURE_ITEM_ID)!;
		expect(run.result).toBeNull();
	});

	it("without usage nothing changes: no usage key anywhere", async () => {
		const root = await claimed();
		await event(root, "succeeded");
		const run = readExecutionRuns(root).runs.find((entry) => entry.itemId === FIXTURE_ITEM_ID)!;
		expect(run.result).not.toBeNull();
		expect("usage" in (run.result as object)).toBe(false);
		expect("usage" in auditEvents(root)[0].details).toBe(false);
	});

	it("rejects malformed usage without recording the event", async () => {
		const root = await claimed();
		const result = await event(root, "started", { inputTokens: -1, outputTokens: "many" });
		expect(result.outcome).toBe("rejected");
		expect(result.reasonCode).toBe("USAGE_INVALID");
		expect(
			auditEvents(root).filter((entry) => entry.details.reasonCode === "EVENT_RECORDED"),
		).toHaveLength(0);
	});

	it("the CLI option --usage-json parses the same shape and refuses garbage", () => {
		expect(parseUsageJson(JSON.stringify(usage))).toEqual(usage);
		expect(() => parseUsageJson("not json")).toThrow(/--usage-json/);
		expect(() => parseUsageJson(JSON.stringify({ inputTokens: 1 }))).toThrow(/outputTokens/);
	});

	it("the MCP tool accepts the optional field and does not require it", async () => {
		const root = await claimed();
		const server = createLetraMcpServer(root, { profile: "agent" });
		const client = new Client({ name: "usage-test", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const { tools } = await client.listTools();
			const tool = tools.find((entry) => entry.name === "execution_event")!;
			const schema = tool.inputSchema as {
				properties: Record<string, unknown>;
				required?: string[];
			};
			expect(Object.keys(schema.properties)).toContain("usage");
			expect(schema.required ?? []).not.toContain("usage");
		} finally {
			await client.close();
			await server.close();
		}
	});
});
