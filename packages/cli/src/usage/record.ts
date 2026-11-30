/**
 * `letra log usage` (ITEM-93): turns the payload of Claude Code's Stop /
 * SubagentStop hook into an `agent_usage` session-log entry.
 *
 * Payload keys used (documented common input fields of every hook event):
 * `session_id`, `transcript_path`, `cwd`, `hook_event_name`.
 *
 * Only counts are stored: tokens, model, session id, the transcript FILE NAME
 * (not its directory), item, run, and per-tool call counts with approximate
 * tokens. Nothing of the transcript content is copied.
 */
import { existsSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { loadWorkflow } from "../commands/flow-init.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { logEntry, queryLog, type LogEntry } from "../session-log.js";
import { readTranscriptUsage } from "./transcript.js";

export const UNATTRIBUTED = "unattributed";

export interface UsageHookPayload {
	session_id?: string;
	transcript_path?: string;
	cwd?: string;
	hook_event_name?: string;
	[key: string]: unknown;
}

export interface UsageOperation {
	tool: string;
	calls: number;
	approxTokens: number;
}

export interface RecordUsageResult {
	recorded: boolean;
	reason?: string;
	entry?: LogEntry;
}

interface Attribution {
	itemId: string | null;
	runId: string | null;
}

/** The item the executor holds a live claim on right now, and its running Run. Ambiguity falls back to unattributed. */
function attribute(root: string, now: number): Attribution {
	const none: Attribution = { itemId: null, runId: null };
	let workflow: ReturnType<typeof loadWorkflow>;
	try {
		workflow = loadWorkflow(root);
	} catch {
		return none;
	}
	const live = (workflow?.items ?? []).filter(
		(item) =>
			item.claimedBy &&
			item.claimExecutorId &&
			typeof item.claimExpiresAt === "string" &&
			Date.parse(item.claimExpiresAt) > now,
	);
	if (live.length !== 1) return none;
	const item = live[0];
	let runId: string | null = null;
	try {
		runId =
			readExecutionRuns(root).runs.find(
				(run) =>
					run.itemId === item.id &&
					run.binding.executorId === item.claimExecutorId &&
					run.status === "running",
			)?.id ?? null;
	} catch {
		runId = null;
	}
	return { itemId: item.id, runId };
}

function alreadyRecorded(root: string, sessionId: string, transcriptId: string): number {
	return queryLog(root, { action: "agent_usage", all: true, debug: true })
		.filter(
			(entry) =>
				entry.details.sessionId === sessionId &&
				entry.details.transcriptId === transcriptId,
		)
		.reduce((max, entry) => Math.max(max, Number(entry.details.cumulativeMessages) || 0), 0);
}

export function recordAgentUsage(
	root: string,
	payload: UsageHookPayload,
	now = Date.now(),
): RecordUsageResult {
	const sessionId = typeof payload.session_id === "string" ? payload.session_id.trim() : "";
	const transcriptPath =
		typeof payload.transcript_path === "string" ? payload.transcript_path : "";
	if (!sessionId) throw new Error("The hook payload has no session_id.");
	if (!transcriptPath) throw new Error("The hook payload has no transcript_path.");
	if (!existsSync(transcriptPath) || !statSync(transcriptPath).isFile())
		throw new Error("The transcript file named by transcript_path was not found.");

	const transcriptId = basename(transcriptPath, extname(transcriptPath));
	const transcript = readTranscriptUsage(transcriptPath);
	// A transcript is append-only: what was recorded before is a prefix of what is read now.
	const skip = alreadyRecorded(root, sessionId, transcriptId);
	const fresh = transcript.messages.slice(skip);
	if (fresh.length === 0)
		return { recorded: false, reason: "no new messages since the last record" };

	const totals = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
	const operations = new Map<string, UsageOperation>();
	const addCall = (tool: string, calls: number, approxTokens: number) => {
		const current = operations.get(tool) ?? { tool, calls: 0, approxTokens: 0 };
		current.calls += calls;
		current.approxTokens += approxTokens;
		operations.set(tool, current);
	};
	for (const message of fresh) {
		totals.input += message.usage.input;
		totals.output += message.usage.output;
		totals.cacheRead += message.usage.cacheRead;
		totals.cacheCreation += message.usage.cacheCreation;
		for (const call of message.letraCalls) addCall(call.tool, 1, call.approxTokens);
	}
	// The message recorded last time was the last one then, so its context growth was still unknown: add it now.
	if (skip > 0)
		for (const call of transcript.messages[skip - 1]?.letraCalls ?? [])
			addCall(call.tool, 0, call.growthTokens);

	const attribution = attribute(root, now);
	const hookEvent =
		typeof payload.hook_event_name === "string" ? payload.hook_event_name : "unknown";
	const entry = logEntry(
		root,
		"agent_usage",
		`Token usage of session ${sessionId} (${hookEvent})`,
		{
			itemId: attribution.itemId ?? undefined,
			details: {
				inputTokens: totals.input,
				outputTokens: totals.output,
				cacheReadTokens: totals.cacheRead,
				cacheCreationTokens: totals.cacheCreation,
				model: fresh.at(-1)?.model ?? transcript.model ?? "unknown",
				sessionId,
				itemId: attribution.itemId ?? UNATTRIBUTED,
				runId: attribution.runId,
				attribution: attribution.itemId ? "claim" : "unattributed",
				hookEvent,
				transcriptId,
				messageCount: fresh.length,
				cumulativeMessages: transcript.messageCount,
				operations: [...operations.values()],
			},
		},
	);
	return { recorded: true, entry };
}
