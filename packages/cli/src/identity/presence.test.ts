import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSignedOperation } from "./signing.js";
import {
	confirmHumanAtTerminal,
	setHumanPresenceConfirmerForTests,
	signWithHumanPresence,
} from "./presence.js";
import { fixtureDir } from "../test/workspace-fixture.js";

const roots: string[] = [];

function workspace(): string {
	const root = mkdtempSync(join(tmpdir(), "letra-presence-"));
	roots.push(root);
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(root), "identity", "local.json"),
		JSON.stringify({
			id: "human:owner",
			osUser: "owner",
			hostname: "test-host",
			createdAt: new Date().toISOString(),
		}),
	);
	return root;
}

/** A fake terminal that answers `answer` to the first question. */
function terminal(answer: string, isTTY = true): NodeJS.ReadStream {
	const stream = new PassThrough() as unknown as NodeJS.ReadStream;
	(stream as { isTTY?: boolean }).isTTY = isTTY;
	setImmediate(() => (stream as unknown as PassThrough).write(`${answer}\n`));
	return stream;
}

const request = { summary: "Aprovar o gate do ITEM-1.", expected: "ITEM-1" };

afterEach(() => {
	setHumanPresenceConfirmerForTests(null);
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("ITEM-10 — the CLI never signs a human decision on its own", () => {
	it("refuses inside an agent runtime, before asking anything", async () => {
		expect(await confirmHumanAtTerminal(request, { CLAUDECODE: "1" }, terminal("ITEM-1"))).toBe(
			"AGENT_RUNTIME",
		);
		expect(
			await confirmHumanAtTerminal(request, { AI_AGENT: "codex" }, terminal("ITEM-1")),
		).toBe("AGENT_RUNTIME");
	});

	it("refuses without an interactive terminal (pipe or script)", async () => {
		expect(await confirmHumanAtTerminal(request, {}, terminal("ITEM-1", false))).toBe(
			"NO_INTERACTIVE_TERMINAL",
		);
	});

	it("refuses when the typed confirmation does not match", async () => {
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		expect(await confirmHumanAtTerminal(request, {}, terminal("yes"))).toBe("NOT_CONFIRMED");
	});

	it("accepts a person who types the expected confirmation", async () => {
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		expect(await confirmHumanAtTerminal(request, {}, terminal("ITEM-1"))).toBeNull();
	});

	it("emits no proof when presence is refused, so the domain refuses and audits the operation", async () => {
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		setHumanPresenceConfirmerForTests(async () => "AGENT_RUNTIME");
		const signed = await signWithHumanPresence(
			workspace(),
			"human:owner",
			"gate.decision",
			{ itemId: "ITEM-1" },
			request,
		);
		expect(signed).toEqual({ refusal: "AGENT_RUNTIME" });
	});

	it("signs a valid proof once presence is confirmed", async () => {
		const root = workspace();
		setHumanPresenceConfirmerForTests(async () => null);
		const details = { itemId: "ITEM-1", decision: "approve" };
		const { proof } = await signWithHumanPresence(
			root,
			"human:owner",
			"gate.decision",
			details,
			request,
		);
		expect(proof).toBeDefined();
		expect(() =>
			assertSignedOperation(root, "human:owner", "gate.decision", details, proof),
		).not.toThrow();
	});
});
