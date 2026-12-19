/**
 * ITEM-164 AC1–AC3: `letra pr accept|waive` with the identity guards as they are (no
 * mocks), a fake `gh`, and a workspace whose item reached the final zone through a
 * recorded human approval.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Workflow, saveWorkflow } from "./flow-init.js";
import prCommand, { type PrCommandDeps } from "./pr.js";
import { workspacePublicKey } from "../identity/signing.js";
import type { PullRequestInfo } from "../pr-acceptance/github.js";
import { proofsInComments, verifyAcceptance } from "../pr-acceptance/proof.js";
import { logEntry, queryLog } from "../session-log.js";
import { useBlankHarness, useWorkspaceFixture } from "../test/workspace-fixture.js";

const MARKERS = [
	"AI_AGENT",
	"CLAUDECODE",
	"CODEX_SANDBOX",
	"CODEX_SANDBOX_NETWORK_DISABLED",
	"CURSOR_AGENT",
];
const HEAD = "e".repeat(40);
const STAMP = "2026-12-19T12:00:00.000Z";

let root: string;
let comments: string[];
let printed: string[];
let pr: PullRequestInfo;
let exitCode: typeof process.exitCode;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "letra-pr-"));
	mkdirSync(root, { recursive: true });
	useWorkspaceFixture(root);
	useBlankHarness(root);
	saveWorkflow(root, {
		version: "1.0",
		name: "aceite",
		createdAt: STAMP,
		updatedAt: STAMP,
		stages: [
			{ id: "fazer", name: "Fazer", order: 0, zone: "flow" },
			{ id: "pronto", name: "Pronto", order: 1, zone: "done" },
		],
		items: [
			{ id: "ITEM-1", description: "aprovado", stage: "pronto", createdAt: STAMP },
			{ id: "ITEM-2", description: "em andamento", stage: "fazer", createdAt: STAMP },
			{
				id: "ITEM-3",
				description: "concluído sem decisão",
				stage: "pronto",
				createdAt: STAMP,
			},
			{ id: "ITEM-4", description: "aprovado e reaberto", stage: "fazer", createdAt: STAMP },
		],
		tools: [],
	} as unknown as Workflow);
	logEntry(root, "decision", "Gate aprovado", {
		itemId: "ITEM-1",
		details: {
			outcome: "accepted",
			reasonCode: "GATE_DECISION_RECORDED",
			decision: "approve",
			from: "fazer",
			to: "pronto",
		},
	});
	// ITEM-4 was approved into the final zone once and reopened since.
	logEntry(root, "decision", "Gate aprovado antes de o item ser reaberto", {
		itemId: "ITEM-4",
		details: { decision: "approve", from: "fazer", to: "pronto" },
	});
	comments = [];
	printed = [];
	pr = {
		repo: "dono/repo",
		number: 5,
		headSha: HEAD,
		branch: "feat/x",
		body: "Letra: ITEM-1",
		url: "https://github.com/dono/repo/pull/5",
	};
	for (const name of MARKERS) vi.stubEnv(name, "");
	vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
	exitCode = process.exitCode;
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function deps(typed: string | null = "DISPENSAR"): PrCommandDeps {
	return {
		github: {
			view: (number) => ({ ...pr, number }),
			comment: (_number, body) => void comments.push(body),
		},
		confirm: async () => typed,
		now: () => new Date("2026-12-19T15:00:00.000Z"),
		cwd: () => root,
	};
}

async function run(args: string[], typed?: string | null) {
	await prCommand(deps(typed)).parseAsync(args, { from: "user" });
	return JSON.parse(printed.join("\n")) as Record<string, unknown>;
}

function verified(item: string | null = "ITEM-1") {
	const { keyId, publicKeyPem } = workspacePublicKey(root);
	return verifyAcceptance(
		{ repo: "dono/repo", pr: 5, headSha: HEAD, item },
		proofsInComments(comments),
		new Map([[keyId, publicKeyPem]]),
	);
}

describe("letra pr accept", () => {
	it("AC1: publishes a proof the check accepts, and logs it", async () => {
		const out = await run(["accept", "5"]);
		expect(out).toMatchObject({
			outcome: "accepted",
			reasonCode: "PR_ACCEPTANCE_PUBLISHED",
			item: "ITEM-1",
			headSha: HEAD,
		});
		expect(comments).toHaveLength(1);
		expect(verified().ok).toBe(true);
		const [entry] = queryLog(root, {
			itemId: "ITEM-1",
			action: "pr_acceptance_issued",
			all: true,
			debug: true,
		});
		expect(entry?.details).toMatchObject({
			kind: "accept",
			repo: "dono/repo",
			pr: 5,
			headSha: HEAD,
		});
	});

	it("AC1: refuses an item still in progress, and publishes nothing", async () => {
		pr = { ...pr, body: "Letra: ITEM-2" };
		const out = await run(["accept", "5"]);
		expect(out).toMatchObject({
			outcome: "rejected",
			reasonCode: "ACCEPTANCE_GATE_MISSING",
			humanRequired: true,
		});
		expect(process.exitCode).toBe(1);
		expect(comments).toEqual([]);
	});

	it("AC1: refuses an item in the final zone with no approval in the log", async () => {
		pr = { ...pr, body: "Letra: ITEM-3" };
		expect(await run(["accept", "5"])).toMatchObject({ reasonCode: "ACCEPTANCE_GATE_MISSING" });
		expect(comments).toEqual([]);
	});

	it("AC1: refuses an item approved once and then reopened", async () => {
		pr = { ...pr, body: "Letra: ITEM-4" };
		expect(await run(["accept", "5"])).toMatchObject({ reasonCode: "ACCEPTANCE_GATE_MISSING" });
		expect(comments).toEqual([]);
	});

	it("refuses a PR that names no item, and a --item that is not the PR's", async () => {
		pr = { ...pr, body: "" };
		expect(await run(["accept", "5", "--item", "ITEM-1"])).toMatchObject({
			reasonCode: "PR_ITEM_MISSING",
		});
		printed = [];
		pr = { ...pr, body: "Letra: ITEM-2" };
		expect(await run(["accept", "5", "--item", "ITEM-1"])).toMatchObject({
			reasonCode: "PR_ITEM_MISMATCH",
		});
		expect(comments).toEqual([]);
	});

	it.for([
		["CLAUDECODE", "1"],
		["CODEX_SANDBOX", "seatbelt"],
		["CURSOR_AGENT", "1"],
		["AI_AGENT", "some-agent_1-0_agent"],
	] as const)(
		"AC2: an agent runtime (%s) is refused with HUMAN_REQUIRED before signing",
		async ([marker, value]) => {
			vi.stubEnv(marker, value);
			for (const args of [
				["accept", "5"],
				["waive", "5", "--reason", "release"],
			]) {
				printed = [];
				expect(await run(args)).toMatchObject({
					outcome: "rejected",
					reasonCode: "HUMAN_REQUIRED",
					humanRequired: true,
				});
			}
			expect(comments).toEqual([]);
			expect(
				queryLog(root, { action: "pr_acceptance_issued", all: true, debug: true }),
			).toEqual([]);
		},
	);
});

describe("letra pr waive", () => {
	it("AC3: publishes a signed waiver with the reason after confirmation, and logs it", async () => {
		pr = { ...pr, body: "" };
		const out = await run(["waive", "5", "--reason", "release 0.16.2"]);
		expect(out).toMatchObject({
			outcome: "accepted",
			reasonCode: "PR_WAIVER_PUBLISHED",
			kind: "waive",
			item: null,
			reason: "release 0.16.2",
		});
		expect(verified(null).ok).toBe(true);
		const [entry] = queryLog(root, { action: "pr_acceptance_issued", all: true, debug: true });
		expect(entry?.details).toMatchObject({ kind: "waive", reason: "release 0.16.2", pr: 5 });
	});

	it.for([
		["no interactive terminal", null, "NO_INTERACTIVE_TERMINAL"],
		["a different word typed", "sim", "NOT_CONFIRMED"],
	] as const)("AC3: refuses with %s, and publishes nothing", async ([, typed, code]) => {
		expect(await run(["waive", "5", "--reason", "release"], typed)).toMatchObject({
			outcome: "rejected",
			reasonCode: code,
			humanRequired: true,
		});
		expect(comments).toEqual([]);
	});

	it("AC3: refuses an empty reason", async () => {
		expect(await run(["waive", "5", "--reason", "   "])).toMatchObject({
			reasonCode: "WAIVER_REASON_REQUIRED",
		});
		expect(comments).toEqual([]);
	});
});
