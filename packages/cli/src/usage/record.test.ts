/**
 * ITEM-93 AC3, AC4, AC5: the Stop hook payload becomes an `agent_usage` log
 * entry made of counts only, attributed to the item the executor holds a claim on.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { readFileSync, rmSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { claimOperation } from "../domain-operations/service.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { jsonlPathForDate, queryLog } from "../session-log.js";
import { BASIC_MESSAGES, TRANSCRIPT_SECRETS, writeTranscript } from "./transcript-fixture.js";
import { recordAgentUsage } from "./record.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

async function claim(root: string): Promise<string> {
	const result = await claimOperation(root, {
		itemId: FIXTURE_ITEM_ID,
		actor: "implementer",
		executorId: "exec-1",
		capability: "write_code",
		ttlMinutes: 60,
		expectedRevision: resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
		reason: "usage test claim",
	});
	expect(result.outcome).toBe("accepted");
	return readExecutionRuns(root).runs.find((run) => run.itemId === FIXTURE_ITEM_ID)!.id;
}

const usageEntries = (root: string) =>
	queryLog(root, { action: "agent_usage", all: true, debug: true });
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("letra log usage (AC3)", () => {
	it("sums the transcript and records agent_usage with the counts, model, session, item and run", async () => {
		const root = workspace();
		const runId = await claim(root);
		const transcript = writeTranscript("sess-abc", BASIC_MESSAGES);
		const result = recordAgentUsage(root, {
			session_id: "sess-abc",
			transcript_path: transcript,
			hook_event_name: "Stop",
		});
		expect(result.recorded).toBe(true);
		const [entry] = usageEntries(root);
		expect(entry.action).toBe("agent_usage");
		expect(entry.itemId).toBe(FIXTURE_ITEM_ID);
		expect(entry.details).toMatchObject({
			inputTokens: 6,
			outputTokens: 600,
			cacheReadTokens: 18000,
			cacheCreationTokens: 450,
			model: "claude-test-model",
			sessionId: "sess-abc",
			itemId: FIXTURE_ITEM_ID,
			runId,
			hookEvent: "Stop",
		});
	});

	it("only reads the transcript file", () => {
		const root = workspace();
		const transcript = writeTranscript("sess-ro", BASIC_MESSAGES);
		const before = { sha: sha(transcript), mtime: statSync(transcript).mtimeMs };
		recordAgentUsage(root, { session_id: "sess-ro", transcript_path: transcript });
		expect({ sha: sha(transcript), mtime: statSync(transcript).mtimeMs }).toEqual(before);
	});

	it("does not double count: a later hook of the same session records only the new messages", () => {
		const root = workspace();
		const path = writeTranscript("sess-inc", BASIC_MESSAGES.slice(0, 2));
		recordAgentUsage(root, { session_id: "sess-inc", transcript_path: path });
		// The transcript is append-only: the next Stop sees the same file with one more message.
		writeTranscript("sess-inc", BASIC_MESSAGES, dirname(path));
		recordAgentUsage(root, { session_id: "sess-inc", transcript_path: path });
		const again = recordAgentUsage(root, { session_id: "sess-inc", transcript_path: path });
		expect(again.recorded).toBe(false);
		const entries = usageEntries(root);
		expect(entries).toHaveLength(2);
		const sum = (key: string) =>
			entries.reduce((total, entry) => total + (entry.details[key] as number), 0);
		expect(sum("inputTokens")).toBe(6);
		expect(sum("outputTokens")).toBe(600);
		expect(sum("cacheReadTokens")).toBe(18000);
		// The context growth of a message that was the last one at the first hook is added by the next hook.
		const ops: Record<string, number> = {};
		for (const entry of entries)
			for (const op of entry.details.operations as Array<{
				tool: string;
				calls: number;
				approxTokens: number;
			}>)
				ops[op.tool] = (ops[op.tool] ?? 0) + op.approxTokens;
		expect(ops).toEqual({ claim: 1150, complete_ac: 300 });
	});

	it("rejects a payload without session or transcript instead of guessing", () => {
		const root = workspace();
		expect(() => recordAgentUsage(root, { session_id: "x" } as never)).toThrow(
			/transcript_path/,
		);
		expect(() =>
			recordAgentUsage(root, { session_id: "x", transcript_path: "/nope/missing.jsonl" }),
		).toThrow(/transcript/i);
		expect(usageEntries(root)).toHaveLength(0);
	});
});

describe("counts only (AC4)", () => {
	it("stores no text of the transcript in the log, in any form", async () => {
		const root = workspace();
		await claim(root);
		const transcript = writeTranscript("sess-priv", BASIC_MESSAGES);
		const transcriptDir = dirname(transcript);
		recordAgentUsage(root, { session_id: "sess-priv", transcript_path: transcript });
		const raw = readFileSync(jsonlPathForDate(root), "utf8");
		const usageLines = raw.split("\n").filter((line) => line.includes("agent_usage"));
		expect(usageLines).toHaveLength(1);
		for (const secret of TRANSCRIPT_SECRETS) expect(usageLines[0]).not.toContain(secret);
		// nor the directory of the transcript: only its base name is kept
		expect(usageLines[0]).not.toContain(transcriptDir);
		expect(usageLines[0]).not.toContain(transcriptDir.replaceAll("\\", "\\\\"));
		expect(usageLines[0]).not.toContain("this line is not json");
	});
});

describe("attribution (AC5)", () => {
	it("goes to the item and Run of the live claim", async () => {
		const root = workspace();
		const runId = await claim(root);
		recordAgentUsage(root, {
			session_id: "s",
			transcript_path: writeTranscript("s", BASIC_MESSAGES),
		});
		const [entry] = usageEntries(root);
		expect(entry.itemId).toBe(FIXTURE_ITEM_ID);
		expect(entry.details.runId).toBe(runId);
		expect(entry.details.attribution).toBe("claim");
	});

	it("is unattributed when no claim is live", () => {
		const root = workspace();
		recordAgentUsage(root, {
			session_id: "s2",
			transcript_path: writeTranscript("s2", BASIC_MESSAGES),
		});
		const [entry] = usageEntries(root);
		expect(entry.itemId).toBeNull();
		expect(entry.details.itemId).toBe("unattributed");
		expect(entry.details.runId).toBeNull();
		expect(entry.details.attribution).toBe("unattributed");
	});
});
