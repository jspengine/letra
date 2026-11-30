import { describe, expect, it } from "vitest";
import { BASIC_MESSAGES, writeTranscript } from "./transcript-fixture.js";
import { readTranscriptUsage } from "./transcript.js";

describe("readTranscriptUsage (ITEM-93 AC3)", () => {
	it("counts each API message once even though the transcript repeats its usage per content block", () => {
		const path = writeTranscript("sess-1", BASIC_MESSAGES);
		const read = readTranscriptUsage(path);
		expect(read.messageCount).toBe(3);
		expect(read.messages).toHaveLength(3);
		const total = (key: "input" | "output" | "cacheRead" | "cacheCreation") =>
			read.messages.reduce((sum, message) => sum + message.usage[key], 0);
		expect(total("input")).toBe(6);
		expect(total("output")).toBe(600);
		expect(total("cacheRead")).toBe(18000);
		expect(total("cacheCreation")).toBe(450);
		expect(read.model).toBe("claude-test-model");
	});

	it("attributes the approximate cost to the Letra tools of a message: its output plus the context growth of the next", () => {
		const read = readTranscriptUsage(writeTranscript("sess-2", BASIC_MESSAGES));
		expect(read.messages[1].letraCalls).toMatchObject([
			{ tool: "claim", approxTokens: 200 + (7052 - 6102) },
		]);
		// The last message has no next one: only its output counts.
		expect(read.messages[2].letraCalls).toMatchObject([
			{ tool: "complete_ac", approxTokens: 300 },
		]);
		expect(read.messages[0].letraCalls).toEqual([]);
	});

	it("ignores unparsable lines and synthetic messages", () => {
		const read = readTranscriptUsage(
			writeTranscript("sess-3", [
				...BASIC_MESSAGES,
				{
					id: "msg_syn",
					model: "<synthetic>",
					usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
				},
			]),
		);
		expect(read.messageCount).toBe(3);
		expect(read.model).toBe("claude-test-model");
	});
});
