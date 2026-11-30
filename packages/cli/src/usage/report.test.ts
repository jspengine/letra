/**
 * ITEM-93 AC6 (report per item and per operation, approximation declared) and
 * AC8 (calibration against the benchmark estimate).
 */
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { logEntry } from "../session-log.js";
import { buildUsageReport, formatUsageReport } from "./report.js";
import { recordAgentUsage } from "./record.js";
import { BASIC_MESSAGES, writeTranscript } from "./transcript-fixture.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function usageDetails(itemId: string, sessionId: string, extra: Record<string, unknown> = {}) {
	return {
		inputTokens: 10,
		outputTokens: 100,
		cacheReadTokens: 1000,
		cacheCreationTokens: 40,
		model: "claude-test-model",
		sessionId,
		itemId,
		runId: null,
		operations: [{ tool: "claim", calls: 1, approxTokens: 400 }],
		...extra,
	};
}

function seeded(): string {
	const root = createBenchFixture();
	roots.push(root);
	logEntry(root, "agent_usage", "usage s1", {
		itemId: FIXTURE_ITEM_ID,
		details: usageDetails(FIXTURE_ITEM_ID, "s1"),
	});
	logEntry(root, "agent_usage", "usage s2", {
		itemId: FIXTURE_ITEM_ID,
		details: usageDetails(FIXTURE_ITEM_ID, "s2", {
			operations: [
				{ tool: "claim", calls: 2, approxTokens: 600 },
				{ tool: "complete_ac", calls: 1, approxTokens: 250 },
			],
		}),
	});
	logEntry(root, "agent_usage", "usage s3", {
		details: usageDetails("unattributed", "s3", { operations: [] }),
	});
	logEntry(root, "agent_usage", "usage other", {
		itemId: "ITEM-2",
		details: usageDetails("ITEM-2", "s4"),
	});
	return root;
}

describe("letra usage report (AC6)", () => {
	it("totals per item, including the unattributed bucket, and splits by operation", () => {
		const report = buildUsageReport(seeded());
		const byItem = Object.fromEntries(report.items.map((item) => [item.itemId, item]));
		expect(Object.keys(byItem).sort()).toEqual([FIXTURE_ITEM_ID, "ITEM-2", "unattributed"]);
		expect(byItem[FIXTURE_ITEM_ID]).toMatchObject({
			sessions: 2,
			inputTokens: 20,
			outputTokens: 200,
			cacheReadTokens: 2000,
			cacheCreationTokens: 80,
			totalTokens: 2300,
		});
		expect(byItem[FIXTURE_ITEM_ID].operations).toEqual([
			{ tool: "claim", calls: 3, approxTokens: 1000 },
			{ tool: "complete_ac", calls: 1, approxTokens: 250 },
		]);
		expect(report.total.totalTokens).toBe(4600);
	});

	it("filters by item", () => {
		const report = buildUsageReport(seeded(), { itemId: FIXTURE_ITEM_ID });
		expect(report.items.map((item) => item.itemId)).toEqual([FIXTURE_ITEM_ID]);
		expect(report.total.totalTokens).toBe(2300);
	});

	it("states in its header that per-operation costs are approximate", () => {
		const text = formatUsageReport(buildUsageReport(seeded()));
		const header = text.split("\n").slice(0, 6).join("\n");
		expect(header).toMatch(/approximate/i);
		expect(text).toContain(FIXTURE_ITEM_ID);
		expect(text).toContain("unattributed");
		expect(text).toContain("claim");
	});

	it("says plainly when nothing was recorded", () => {
		const root = createBenchFixture();
		roots.push(root);
		const report = buildUsageReport(root);
		expect(report.items).toEqual([]);
		expect(formatUsageReport(report)).toMatch(/no usage recorded/i);
	});

	it("reads usage reported by adapters without hook through execution_event", () => {
		const root = createBenchFixture();
		roots.push(root);
		logEntry(root, "agent_execution_event", "event", {
			itemId: FIXTURE_ITEM_ID,
			details: {
				status: "succeeded",
				usage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 3, model: "codex-test" },
			},
		});
		const [item] = buildUsageReport(root).items;
		expect(item).toMatchObject({
			itemId: FIXTURE_ITEM_ID,
			inputTokens: 5,
			outputTokens: 7,
			cacheReadTokens: 3,
			totalTokens: 15,
			sources: { hook: 0, execution_event: 1 },
		});
	});

	it("works end to end from a real hook run", () => {
		const root = createBenchFixture();
		roots.push(root);
		recordAgentUsage(root, {
			session_id: "e2e",
			transcript_path: writeTranscript("e2e", BASIC_MESSAGES),
		});
		const report = buildUsageReport(root);
		expect(report.items[0]).toMatchObject({
			itemId: "unattributed",
			totalTokens: 6 + 600 + 18000 + 450,
		});
		expect(report.items[0].operations.map((op) => op.tool)).toEqual(["claim", "complete_ac"]);
	});
});

describe("calibration (AC8)", () => {
	const estimates = {
		source: "fixture benchmark (ceil(characters / 4))",
		toolsListAgentTokens: 2265,
		operationTokens: { claim: 782, complete_ac: 782 },
	};

	it("compares the real total with the benchmark estimate and shows the percentage difference", () => {
		const report = buildUsageReport(seeded(), { itemId: FIXTURE_ITEM_ID, estimates });
		// 2 sessions x tools_list + 3 claims + 1 complete_ac
		const estimated = 2 * 2265 + 3 * 782 + 1 * 782;
		expect(report.calibration).toMatchObject({
			itemId: FIXTURE_ITEM_ID,
			realTotalTokens: 2300,
			estimatedTokens: estimated,
			differencePercent: Math.round(((2300 - estimated) / estimated) * 1000) / 10,
			operations: { realApproxTokens: 1250, estimatedTokens: 4 * 782 },
		});
		const text = formatUsageReport(report);
		expect(text).toMatch(/calibration/i);
		expect(text).toContain(`${report.calibration!.differencePercent}%`);
	});

	it("is only produced for one item, when estimates are available", () => {
		expect(buildUsageReport(seeded(), { estimates }).calibration).toBeUndefined();
		expect(buildUsageReport(seeded(), { itemId: FIXTURE_ITEM_ID }).calibration).toBeUndefined();
	});
});
