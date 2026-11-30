/**
 * Synthetic Claude Code transcript used by the usage tests (ITEM-93).
 *
 * Only the STRUCTURE was learned from real transcripts (JSONL, one entry per
 * content block of an assistant message, all entries of one API message sharing
 * `message.id` and repeating the same `message.usage`). Ids, numbers and texts
 * here are made up. `TRANSCRIPT_SECRETS` are the texts that must never reach
 * what Letra stores.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TRANSCRIPT_SECRETS = [
	"SECRET-USER-PROMPT-alpha",
	"SECRET-ASSISTANT-TEXT-bravo",
	"SECRET-TOOL-INPUT-charlie",
	"SECRET-FILE-PATH-delta/private.ts",
];

export interface FixtureUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheCreation: number;
}

export interface FixtureMessage {
	id: string;
	model?: string;
	usage: FixtureUsage;
	/** Tool names called in this message (one `tool_use` block each). */
	tools?: string[];
}

function usageObject(usage: FixtureUsage): Record<string, unknown> {
	return {
		input_tokens: usage.input,
		cache_creation_input_tokens: usage.cacheCreation,
		cache_read_input_tokens: usage.cacheRead,
		output_tokens: usage.output,
		service_tier: "standard",
		cache_creation: { ephemeral_5m_input_tokens: usage.cacheCreation },
	};
}

export function transcriptLines(sessionId: string, messages: FixtureMessage[]): string[] {
	const lines: string[] = [
		JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId }),
		JSON.stringify({
			type: "user",
			sessionId,
			message: { role: "user", content: TRANSCRIPT_SECRETS[0] },
		}),
	];
	for (const message of messages) {
		const blocks: unknown[] = [
			{ type: "thinking", thinking: TRANSCRIPT_SECRETS[1] },
			{ type: "text", text: TRANSCRIPT_SECRETS[1] },
			...(message.tools ?? []).map((name, index) => ({
				type: "tool_use",
				id: `toolu_${message.id}_${index}`,
				name,
				input: { note: TRANSCRIPT_SECRETS[2], file_path: TRANSCRIPT_SECRETS[3] },
			})),
		];
		// Real transcripts write one entry per content block, all with the same message id and usage.
		for (const block of blocks) {
			lines.push(
				JSON.stringify({
					type: "assistant",
					sessionId,
					isSidechain: false,
					message: {
						id: message.id,
						model: message.model ?? "claude-test-model",
						role: "assistant",
						content: [block],
						usage: usageObject(message.usage),
					},
				}),
			);
		}
		lines.push(
			JSON.stringify({
				type: "user",
				sessionId,
				message: {
					role: "user",
					content: [{ type: "tool_result", content: TRANSCRIPT_SECRETS[3] }],
				},
			}),
		);
	}
	lines.push("{ this line is not json");
	return lines;
}

export function writeTranscript(
	sessionId: string,
	messages: FixtureMessage[],
	dir?: string,
): string {
	const directory = dir ?? mkdtempSync(join(tmpdir(), "letra-transcript-"));
	const path = join(directory, `${sessionId}.jsonl`);
	writeFileSync(path, `${transcriptLines(sessionId, messages).join("\n")}\n`);
	return path;
}

/**
 * Three API messages. Totals: input 6, output 600, cacheRead 5000+6000+7000, cacheCreation 300+100+50.
 * m2 calls claim and m3 calls complete_ac (both Letra MCP tools); m1 calls a Bash tool.
 */
export const BASIC_MESSAGES: FixtureMessage[] = [
	{
		id: "msg_a1",
		usage: { input: 2, output: 100, cacheRead: 5000, cacheCreation: 300 },
		tools: ["Bash"],
	},
	{
		id: "msg_a2",
		usage: { input: 2, output: 200, cacheRead: 6000, cacheCreation: 100 },
		tools: ["mcp__letra__claim"],
	},
	{
		id: "msg_a3",
		usage: { input: 2, output: 300, cacheRead: 7000, cacheCreation: 50 },
		tools: ["mcp__letra__complete_ac"],
	},
];
