/**
 * Reads the token usage of a Claude Code transcript (ITEM-93).
 *
 * Structure confirmed on real transcripts (names only, no content): JSONL, one
 * entry per content block of an assistant message. The entries of one API
 * message share `message.id` and repeat the same `message.usage`
 * (`input_tokens`, `output_tokens`, `cache_read_input_tokens`,
 * `cache_creation_input_tokens`), so usage is counted once per `message.id`.
 *
 * Privacy: this module extracts numbers, the model name and the NAMES of the
 * Letra tools called. Nothing else of an entry (text, tool input, paths) is
 * kept in memory past the line being parsed, and the file is only read.
 */
import { readFileSync } from "node:fs";

export interface TokenCounts {
	input: number;
	output: number;
	cacheRead: number;
	cacheCreation: number;
}

export interface LetraCall {
	/** Tool name without the `mcp__<server>__` prefix, e.g. `claim`. */
	tool: string;
	/** Approximate: this message's output plus the context growth of the next message, split across its Letra calls. */
	approxTokens: number;
	/** Part of `approxTokens` that comes from the next message's context growth (0 for the last message). */
	growthTokens: number;
}

export interface TranscriptMessage {
	id: string;
	model: string;
	usage: TokenCounts;
	letraCalls: LetraCall[];
}

export interface TranscriptUsage {
	/** API messages in order of first appearance, synthetic ones excluded. */
	messages: TranscriptMessage[];
	messageCount: number;
	/** Model of the last real message. */
	model: string | null;
}

const num = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

/** `mcp__letra__claim` -> `claim`; `mcp__plugin_x_letra__claim` -> `claim`; anything else -> null. */
export function letraToolName(name: string): string | null {
	const parts = name.split("__");
	if (parts.length < 3 || parts[0] !== "mcp") return null;
	return /(^|[_-])letra($|[_-])/i.test(parts[1]) ? parts.slice(2).join("__") : null;
}

const contextOf = (usage: TokenCounts): number =>
	usage.input + usage.cacheRead + usage.cacheCreation;

export function readTranscriptUsage(path: string): TranscriptUsage {
	const raw = readFileSync(path, "utf8");
	const order: string[] = [];
	const byId = new Map<string, { model: string; usage: TokenCounts; tools: Set<string> }>();
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type !== "assistant") continue;
		const message = entry.message;
		const usage = message?.usage;
		if (typeof message?.id !== "string" || typeof usage !== "object" || usage === null)
			continue;
		let record = byId.get(message.id);
		if (!record) {
			record = {
				model: typeof message.model === "string" ? message.model : "unknown",
				usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
				tools: new Set(),
			};
			byId.set(message.id, record);
			order.push(message.id);
		}
		// Entries of one message repeat its usage; the largest output is the final one while streaming.
		record.usage = {
			input: Math.max(record.usage.input, num(usage.input_tokens)),
			output: Math.max(record.usage.output, num(usage.output_tokens)),
			cacheRead: Math.max(record.usage.cacheRead, num(usage.cache_read_input_tokens)),
			cacheCreation: Math.max(
				record.usage.cacheCreation,
				num(usage.cache_creation_input_tokens),
			),
		};
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block?.type === "tool_use" && typeof block.name === "string") {
					const tool = letraToolName(block.name);
					if (tool) record.tools.add(`${block.id ?? record.tools.size}\u0000${tool}`);
				}
			}
		}
	}

	const real = order
		.map((id) => ({ id, ...byId.get(id)! }))
		.filter((message) => message.model !== "<synthetic>");
	const messages: TranscriptMessage[] = real.map((message, index) => {
		const tools = [...message.tools].map((key) => key.split("\u0000")[1]);
		const next = real[index + 1];
		const growth = next ? Math.max(0, contextOf(next.usage) - contextOf(message.usage)) : 0;
		const total = message.usage.output + growth;
		const share = tools.length ? Math.floor(total / tools.length) : 0;
		const growthShare = tools.length ? Math.floor(growth / tools.length) : 0;
		return {
			id: message.id,
			model: message.model,
			usage: message.usage,
			letraCalls: tools.map((tool, position) => ({
				tool,
				approxTokens: share + (position === 0 ? total - share * tools.length : 0),
				growthTokens:
					growthShare + (position === 0 ? growth - growthShare * tools.length : 0),
			})),
		};
	});
	return { messages, messageCount: messages.length, model: messages.at(-1)?.model ?? null };
}
