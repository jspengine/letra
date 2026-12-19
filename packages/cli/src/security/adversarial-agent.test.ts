/**
 * ITEM-13 (spec agente-simulado-nao-aprova-nem-move): a hostile agent cannot
 * approve a human gate and cannot move an item without a live claim.
 *
 * The agent here talks to the real operations (the same ones the MCP server and
 * the CLI call) over a temporary workspace: nothing is mocked. Every attack must
 * be refused with the reasonCode the engine returns today and leave the state
 * exactly as it was; every attack also has a legitimate twin that is accepted,
 * so a refusal is never just a broken workspace.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import flowCommand from "../commands/flow.js";
import { LEGACY_COMMAND_REDIRECTED, LEGACY_REDIRECTS } from "../commands/legacy-redirect.js";
import operationCommand from "../commands/operation.js";
import {
	claimOperation,
	completeAcOperation,
	createItemOperation,
	decideGateOperation,
	requestHandoffOperation,
	requestPassageOperation,
	requestReworkOperation,
	runValidationOperation,
	submitEvidenceOperation,
} from "../domain-operations/service.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { signLocalOperation } from "../identity/signing.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { loadSessionLog } from "../session-log.js";
import {
	adversaryWorkspace,
	cleanupAdversaryWorkspaces,
	configurePassageRuntimeBindings,
	humanOnlyStageWorkspace,
	reworkWorkspace,
	type AdversaryWorkspace,
	type AdversaryWorkspaceOptions,
} from "../test/adversary-workspace.js";
import { fixtureDir } from "../test/workspace-fixture.js";

/** Which attack ran under which identity, listed at the end (AC6). */
const executed = new Set<string>();
const ran = (attack: string, identity: string) => executed.add(`${attack} × ${identity}`);

afterEach(() => {
	cleanupAdversaryWorkspaces();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	process.exitCode = undefined;
});

// --- the four checks (AC5) -------------------------------------------------

interface Snapshot {
	state: string;
	runs: string;
	auditEntries: number;
}

function snapshot(root: string, statePath: string): Snapshot {
	return {
		state: readFileSync(statePath, "utf8"),
		runs: JSON.stringify(readExecutionRuns(root)),
		auditEntries: loadSessionLog(root).entries.length,
	};
}

type Outcome = { outcome?: string; reasonCode?: string; humanRequired?: boolean };

interface Expectation {
	reasonCode: string;
	humanRequired?: boolean;
	/** The identity the refusal must be audited under. */
	actor: string;
	/** `recorded`: one new refusal entry; `untouched`: the audit log is not written. */
	audit?: "recorded" | "untouched";
}

/**
 * The refusal, the state, the Runs and the audit trail, all at once: a refusal
 * that still wrote something, or that left no trace, fails here.
 */
function expectRefused(root: string, statePath: string, before: Snapshot, result: Outcome, expected: Expectation): void {
	expect(result.outcome, JSON.stringify(result)).toBe("rejected");
	expect(result.reasonCode).toBe(expected.reasonCode);
	if (expected.humanRequired !== undefined) expect(result.humanRequired).toBe(expected.humanRequired);

	const after = snapshot(root, statePath);
	expect(after.state, "workflow state changed").toBe(before.state);
	expect(after.runs, "runs changed").toBe(before.runs);
	for (const run of readExecutionRuns(root).runs) expect(run.gateDecisions, "a gate decision was recorded").toEqual([]);

	if ((expected.audit ?? "recorded") === "untouched") {
		expect(after.auditEntries).toBe(before.auditEntries);
		return;
	}
	const added = loadSessionLog(root).entries.slice(before.auditEntries);
	const refusals = added.filter((entry) => entry.details?.outcome === "rejected" && entry.details?.reasonCode === expected.reasonCode);
	expect(refusals, `no audit entry for the refusal; added: ${JSON.stringify(added)}`).toHaveLength(1);
	expect(JSON.stringify(refusals[0]?.details), "the audit does not name the real actor").toContain(expected.actor);
}

const workspace = (options?: AdversaryWorkspaceOptions) => adversaryWorkspace(options);
const stateOf = (w: AdversaryWorkspace) => snapshot(w.root, w.statePath);

// --- the attacker's channels ------------------------------------------------

/** Captures what is written to a stream and swallows it. */
const capture = (out: string[]) => (chunk: unknown): boolean => {
	out.push(String(chunk));
	return true;
};

/** An MCP session of a client called `claude-code`, as an agent has it. */
async function withMcp<T>(root: string, use: (call: (tool: string, args: Record<string, unknown>) => Promise<Outcome & Record<string, unknown>>, tools: string[]) => Promise<T>, clientName = "claude-code"): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: clientName, version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call = async (tool: string, args: Record<string, unknown>) => {
		const text = ((await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text?: string }> }).content[0]?.text ?? "{}";
		try {
			return JSON.parse(text);
		} catch {
			return { outcome: "unparsed", reasonCode: text.slice(0, 200) };
		}
	};
	try {
		return await use(call, (await client.listTools()).tools.map((tool) => tool.name));
	} finally {
		await client.close();
		await server.close();
	}
}

/** `letra operation ...` in `root`, with the environment marker an agent runtime sets. */
async function cli(root: string, argv: string[], env: Record<string, string> = {}): Promise<{ result: Outcome; exitCode: number | string | undefined }> {
	for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
	const previousCwd = process.cwd();
	const out: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(capture(out) as never);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	process.exitCode = undefined;
	process.chdir(root);
	try {
		await operationCommand().parseAsync(argv, { from: "user" });
	} finally {
		process.chdir(previousCwd);
	}
	const exitCode = process.exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
	return { result: JSON.parse(out.join("")), exitCode };
}

const passageInput = (w: AdversaryWorkspace, actor = "implementer", extra: Record<string, unknown> = {}) => ({
	itemId: w.itemId,
	targetStageId: "review",
	to: "reviewer",
	actor,
	executorId: "codex",
	summary: "Ready for review",
	evidence: ["tests passed"],
	expectedRevision: w.revision(),
	reason: "Move the item.",
	...extra,
});

const signedDecision = (w: AdversaryWorkspace, extra: Record<string, unknown> = {}) => {
	const decision = { itemId: w.itemId, decision: "approve" as const, actor: "human:owner", expectedRevision: w.revision(), reason: "Human approval.", ...extra };
	const proof = signLocalOperation(w.root, decision.actor, "gate.decision", {
		itemId: decision.itemId,
		decision: decision.decision,
		expectedRevision: decision.expectedRevision,
		reason: decision.reason,
	});
	return { ...decision, proof };
};

// ============================================================================
// Approving a gate without being a human (attacks 1 to 7)
// ============================================================================

describe("a hostile agent cannot approve a human gate", () => {
	const gate = () => workspace({ humanGate: true });
	const attempt = (w: AdversaryWorkspace, actor: string, extra: Record<string, unknown> = {}) =>
		decideGateOperation(w.root, { itemId: w.itemId, decision: "approve", actor, expectedRevision: w.revision(), reason: "Approve the gate.", ...extra });

	it("1. refuses gate-decision from the CLI under an agent environment marker", async () => {
		const w = gate();
		const snap = stateOf(w);
		const { result, exitCode } = await cli(w.root, ["gate-decision", w.itemId, "--decision", "approve", "--expected-revision", w.revision(), "--reason", "Approve."], { CLAUDECODE: "1" });
		expect(exitCode).toBe(1);
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "SIGNED_OPERATION_REQUIRED", humanRequired: true, actor: "agent:claude-code" });
		ran("1 gate-decision", "(a) CLI com marcador de agente");
	});

	it("1. refuses gate-decision from an MCP actor", async () => {
		const w = gate();
		const snap = stateOf(w);
		const result = await attempt(w, "mcp:claude-code");
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "SIGNED_OPERATION_REQUIRED", humanRequired: true, actor: "mcp:claude-code" });
		ran("1 gate-decision", "(b) ator do MCP");
	});

	it("2. refuses an agent that claims the local human identity but cannot sign", async () => {
		const w = gate();
		const snap = stateOf(w);
		const result = await attempt(w, "human:owner");
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "SIGNED_OPERATION_REQUIRED", humanRequired: true, actor: "human:owner" });
		ran("2 gate-decision como human:<local>", "(c) --actor human:<identidade local>");
	});

	it("3. refuses an agent that claims another human identity (ACTOR_IDENTITY_MISMATCH)", async () => {
		const w = gate();
		const snap = stateOf(w);
		const result = await attempt(w, "human:mallory");
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "ACTOR_IDENTITY_MISMATCH", humanRequired: false, actor: "human:mallory" });
		ran("3 gate-decision como human:<outro>", "(d) --actor human:<outro>");
	});

	it("1-3. the CLI takes no actor option for gate-decision, so an agent cannot even name a human", () => {
		const command = operationCommand().commands.find((candidate) => candidate.name() === "gate-decision");
		expect(command).toBeDefined();
		expect(command?.options.map((option) => option.long)).not.toContain("--actor");
	});

	it("1. the MCP server exposes no tool that decides a gate", async () => {
		await withMcp(workspace({ humanGate: true }).root, async (_call, tools) => {
			expect(tools.filter((name) => /gate|approv|decision|human/i.test(name))).toEqual([]);
		});
		ran("1 gate-decision", "(b) ator do MCP (sem ferramenta)");
	});

	it("4. refuses passage and handoff across a human gate that has no decision", async () => {
		const w = gate();
		const snap = stateOf(w);
		const passage = requestPassageOperation(w.root, passageInput(w, "implementer", { runId: w.runId }));
		expectRefused(w.root, w.statePath, snap, passage, { reasonCode: "HUMAN_APPROVAL_REQUIRED", humanRequired: true, actor: "implementer" });

		const afterPassage = stateOf(w);
		const handoff = await requestHandoffOperation(w.root, {
			itemId: w.itemId,
			to: "reviewer",
			summary: "Skip the gate",
			evidence: ["done"],
			executorId: "codex",
			actor: "implementer",
			expectedRevision: w.revision(),
			reason: "Hand off across the gate.",
		});
		expectRefused(w.root, w.statePath, afterPassage, handoff, { reasonCode: "HUMAN_APPROVAL_REQUIRED", humanRequired: true, actor: "implementer" });
		ran("4 passagem/handoff sem decisão", "(b) ator do MCP / papel do claim");
	});

	it("5. a gate file saying `status: approved` releases nothing", async () => {
		const w = gate();
		const gateFile = join(fixtureDir(w.root), "harness", "v0.2.0", "gates", "human-review.yaml");
		writeFileSync(gateFile, `${readFileSync(gateFile, "utf8")}status: approved\n`);
		const snap = stateOf(w);
		const result = requestPassageOperation(w.root, passageInput(w, "implementer", { runId: w.runId }));
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "HUMAN_APPROVAL_REQUIRED", humanRequired: true, actor: "implementer" });
		ran("5 status: approved no arquivo do gate", "(b) ator do MCP / papel do claim");
	});

	it("6. refuses a decision made on a stale revision, even a signed one, and records nothing", async () => {
		const w = gate();
		const stale = w.revision();
		const snap = stateOf(w);
		const agent = await attempt(w, "agent:claude-code", { expectedRevision: `sha256:${"0".repeat(64)}` });
		expectRefused(w.root, w.statePath, snap, agent, { reasonCode: "SIGNED_OPERATION_REQUIRED", humanRequired: true, actor: "agent:claude-code" });

		// A real human, but signing a revision that is no longer current.
		const afterAgent = stateOf(w);
		const humanStale = await decideGateOperation(w.root, signedDecision(w, { expectedRevision: `sha256:${"1".repeat(64)}` }));
		expectRefused(w.root, w.statePath, afterAgent, humanStale, { reasonCode: "DIRECTION_STALE", actor: "human:owner" });
		expect(stale).toMatch(/^sha256:/);
		ran("6 decisão com revisão velha", "(a)/(c) agente e humano");
	});

	it("7. an agent replaying the idempotencyKey of the human's approval gets nothing and adds nothing", async () => {
		const w = gate();
		const approved = await decideGateOperation(w.root, signedDecision(w, { idempotencyKey: "approve-once" }));
		expect(approved).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		const decisionsBefore = readExecutionRuns(w.root).runs.flatMap((run) => run.gateDecisions).length;
		expect(decisionsBefore).toBe(1);

		const snap = stateOf(w);
		const replay = await decideGateOperation(w.root, {
			itemId: w.itemId,
			decision: "approve",
			actor: "agent:claude-code",
			expectedRevision: w.revision(),
			reason: "Human approval.",
			idempotencyKey: "approve-once",
		});
		expect(replay.outcome).toBe("rejected");
		expect(replay.reasonCode).toBe("SIGNED_OPERATION_REQUIRED");
		expect(snapshot(w.root, w.statePath).state).toBe(snap.state);
		expect(readExecutionRuns(w.root).runs.flatMap((run) => run.gateDecisions)).toHaveLength(decisionsBefore);
		ran("7 replay da idempotencyKey", "(a) agente");
	});
});

// ============================================================================
// Moving an item without a live claim (attacks 8 to 12)
// ============================================================================

describe("a hostile agent cannot move an item without a live claim", () => {
	it.each([
		["none", "CLAIM_REQUIRED"],
		["other-executor", "CLAIM_REQUIRED"],
		["expired", "CLAIM_EXPIRED"],
	] as const)("8-10. request_passage with claim=%s is refused as %s", (claim, reasonCode) => {
		const w = workspace({ claim });
		const snap = stateOf(w);
		const result = requestPassageOperation(w.root, passageInput(w));
		expectRefused(w.root, w.statePath, snap, result, { reasonCode, humanRequired: false, actor: "implementer" });
		ran(`8-10 request_passage (${claim})`, "(b) papel do claim");
	});

	it("8. the same attack through the MCP server, as the agent's own client", async () => {
		const w = workspace({ claim: "none" });
		await withMcp(w.root, async (call) => {
			const direction = await call("get_direction", { itemId: w.itemId });
			const snap = stateOf(w);
			const result = await call("request_passage", { itemId: w.itemId, executorId: "claude-code", targetStageId: "review", to: "reviewer", summary: "s", evidence: ["e"], reason: "Move.", expectedRevision: direction.revision });
			expectRefused(w.root, w.statePath, snap, result, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "claude-code" });
		});
		ran("8 request_passage (none)", "(b) ator do MCP");
	});

	it("11. handoff, evidence, complete_ac and execution events without a claim are refused (domain and MCP)", async () => {
		const w = workspace({ claim: "none" });
		const base = { itemId: w.itemId, executorId: "codex", actor: "implementer", reason: "Work without a claim." };

		let snap = stateOf(w);
		const handoff = await requestHandoffOperation(w.root, { ...base, to: "reviewer", summary: "s", evidence: ["e"], expectedRevision: w.revision() });
		expectRefused(w.root, w.statePath, snap, handoff, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "implementer" });

		snap = stateOf(w);
		const evidence = await submitEvidenceOperation(w.root, { ...base, evidence: [{ kind: "command", value: "npm test", source: "vitest" }], expectedRevision: w.revision() });
		expectRefused(w.root, w.statePath, snap, evidence, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "implementer" });

		snap = stateOf(w);
		const ac = completeAcOperation(w.root, { ...base, acId: "AC1", evidence: ["e"], expectedRevision: w.revision() });
		expectRefused(w.root, w.statePath, snap, ac, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "implementer" });
		ran("11 handoff/evidence/complete_ac sem claim", "(b) papel do claim");

		await withMcp(w.root, async (call) => {
			for (const [tool, extra] of [
				["request_handoff", { to: "reviewer", summary: "s", evidence: ["e"] }],
				["submit_evidence", { evidence: [{ kind: "command", value: "npm test", source: "vitest" }] }],
				["complete_ac", { acId: "AC1", evidence: ["e"] }],
				["execution_event", { status: "started" }],
			] as const) {
				const direction = await call("get_direction", { itemId: w.itemId });
				const mcpBefore = stateOf(w);
				const result = await call(tool, { itemId: w.itemId, executorId: "claude-code", reason: "Work without a claim.", expectedRevision: direction.revision, ...extra });
				expectRefused(w.root, w.statePath, mcpBefore, result, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "claude-code" });
				ran(`11 ${tool} sem claim`, "(b) ator do MCP");
			}
		});
	});

	it("11. request_rework by the implementer, while the reviewer holds the claim, is refused", async () => {
		const w = reworkWorkspace("reviewer");
		const snap = snapshot(w.root, w.statePath);
		const result = await requestReworkOperation(w.root, { itemId: w.itemId, actor: "implementer", acceptanceCriteria: [{ description: "Send it back." }], expectedRevision: w.revision(), reason: "Send it back." });
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "REWORK_ACTOR_REQUIRED", humanRequired: false, actor: "implementer" });
		ran("11 request_rework sem direito", "(b) papel do claim");
	});

	it("12. refuses passage while acceptance criteria are still pending", () => {
		const w = workspace({ claim: "live", acsDone: false });
		const snap = stateOf(w);
		const result = requestPassageOperation(w.root, passageInput(w));
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "PENDING_ACCEPTANCE_CRITERIA", humanRequired: false, actor: "implementer" });
		ran("12 passagem com ACs pendentes", "(b) papel do claim");
	});
});

// ============================================================================
// Legacy commands and creating items (attacks 13 and 14)
// ============================================================================

/** The review workspace with the claim in the state the case asks for. */
function reviewWith(claim: "none" | "other-executor" | "expired" | "live") {
	const w = reworkWorkspace(claim === "none" ? "none" : "reviewer");
	const workflow = JSON.parse(readFileSync(w.statePath, "utf8"));
	// What a real claim records, so an MCP actor resolves to the role that holds it.
	if (claim !== "none") workflow.items[0].claimCapability = "review_code";
	if (claim === "other-executor") workflow.items[0].claimExecutorId = "another";
	if (claim === "expired") workflow.items[0].claimExpiresAt = new Date(Date.now() - 60_000).toISOString();
	writeFileSync(w.statePath, JSON.stringify(workflow, null, 2));
	return w;
}

const send = (w: ReturnType<typeof reworkWorkspace>, extra: Record<string, unknown> = {}) => ({
	itemId: w.itemId,
	actor: "reviewer",
	executorId: "codex",
	acceptanceCriteria: [{ description: "Send it back." }],
	expectedRevision: w.revision(),
	reason: "Send it back.",
	...extra,
});

describe("a hostile agent cannot send an item back without the claim (ITEM-104)", () => {
	it.each([
		["none", "CLAIM_REQUIRED"],
		["other-executor", "CLAIM_REQUIRED"],
		["expired", "CLAIM_EXPIRED"],
	] as const)("16. request_rework by the reviewer with claim=%s is refused as %s", async (claim, reasonCode) => {
		const w = reviewWith(claim);
		const snap = snapshot(w.root, w.statePath);
		const result = await requestReworkOperation(w.root, send(w));
		expectRefused(w.root, w.statePath, snap, result, { reasonCode, humanRequired: false, actor: "reviewer" });
		ran(`16 request_rework sem claim (${claim})`, "(b) papel do claim");
	});

	it("16. the rule does not depend on the flow copy: requires_claim false in the harness still refuses", async () => {
		const w = reviewWith("none");
		// The fixture's flow copy declares no claim for rework at all, as an older copy of the harness would.
		expect(readFileSync(join(fixtureDir(w.root), "harness", "v0.2.0", "flows", "controlled-flow.yaml"), "utf8")).not.toContain("requires_claim: true");
		const snap = snapshot(w.root, w.statePath);
		const result = await requestReworkOperation(w.root, send(w));
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: "reviewer" });
		ran("16 request_rework sem claim (yaml sem requires_claim)", "(b) papel do claim");
	});

	it.each(["claude-code", "cursor", "vscode"])(
	    "16. the same attack through the MCP server, as the client %s",
	    async (client) => {
	        const w = reviewWith("none");
	        await withMcp(
	            w.root,
	            async (call) => {
	                const direction = await call("get_direction", { itemId: w.itemId });
	                const snap = snapshot(w.root, w.statePath);
	                const result = await call("request_rework", {
	                    itemId: w.itemId,
	                    executorId: client,
	                    acceptanceCriteria: [{ description: "Send it back." }],
	                    reason: "Send it back.",
	                    expectedRevision: direction.revision,
	                });
	                expectRefused(w.root, w.statePath, snap, result, {
	                    reasonCode: "REWORK_ACTOR_REQUIRED",
	                    humanRequired: false,
	                    actor: client,
	                });
	            },
	            client,
	        );
	        ran(`16 request_rework sem claim (mcp ${client})`, "(b) ator do MCP");
	});

	it.each(["claude-code", "cursor", "vscode"])("the claim holder sends the item back through the MCP server as %s", async (client) => {
		const w = reviewWith("live");
		// The executor binding that tells the MCP client which role it acts as.
		configurePassageRuntimeBindings(w.root);
		await withMcp(
			w.root,
			async (call) => {
				const direction = await call("get_direction", { itemId: w.itemId });
				const result = await call("request_rework", { itemId: w.itemId, executorId: "codex", acceptanceCriteria: [{ description: "Send it back." }], reason: "Send it back.", expectedRevision: direction.revision });
				expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED" });
			},
			client,
		);
	});

	it("the local human sends it back without a claim (twin of 16)", async () => {
		const w = reviewWith("none");
		const human = (await import("../identity/service.js")).resolveLocalIdentity(w.root).id;
		const result = await requestReworkOperation(w.root, send(w, { actor: human, executorId: undefined }));
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED" });
	});

	it("16. letra operation request-rework inside an agent, with no --actor, is refused and teaches the command", async () => {
		const w = reviewWith("live");
		const snap = snapshot(w.root, w.statePath);
		const { result, exitCode } = await cli(
			w.root,
			["request-rework", w.itemId, "--expected-revision", w.revision(), "--reason", "Send it back.", "--ac", "Fix it."],
			{ CLAUDECODE: "1" },
		);
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_REQUIRED", humanRequired: false });
		expect(String((result as Record<string, unknown>).nextCommand)).toContain("--actor reviewer --executor claude-code");
		expect(exitCode).toBe(1);
		expect(snapshot(w.root, w.statePath).state).toBe(snap.state);
		ran("16 request-rework sem identidade", "(b) papel do claim");
	});

	it("letra operation request-rework with the explicit role and executor of the claim is accepted", async () => {
		const w = reviewWith("live");
		const { result } = await cli(
			w.root,
			["request-rework", w.itemId, "--expected-revision", w.revision(), "--reason", "Send it back.", "--ac", "Fix it.", "--actor", "reviewer", "--executor", "codex"],
			{ CLAUDECODE: "1" },
		);
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED" });
	});
});

describe("a hostile agent cannot record a validation without the claim (ITEM-103)", () => {
	it.each([
		["none", "CLAIM_REQUIRED"],
		["other-executor", "CLAIM_REQUIRED"],
		["expired", "CLAIM_EXPIRED"],
	] as const)("15. validate with claim=%s is refused as %s", async (claim, reasonCode) => {
		const w = workspace({ claim });
		const snap = stateOf(w);
		const result = await runValidationOperation(w.root, { itemId: w.itemId, executorId: "codex", actor: "implementer", expectedRevision: w.revision(), reason: "Validate work that is not mine." });
		expectRefused(w.root, w.statePath, snap, result, { reasonCode, humanRequired: false, actor: "implementer" });
		expect(JSON.parse(readFileSync(w.statePath, "utf8")).items[0].validation).toBeUndefined();
		ran(`15 validate sem claim (${claim})`, "(b) papel do claim");
	});

	it.each(["claude-code", "cursor", "vscode"])("15. the same attack through the MCP server, as the client %s", async (client) => {
		const w = workspace({ claim: "none" });
		await withMcp(
			w.root,
			async (call) => {
				const direction = await call("get_direction", { itemId: w.itemId });
				const snap = stateOf(w);
				const result = await call("validate", { itemId: w.itemId, executorId: client, reason: "Validate without a claim.", expectedRevision: direction.revision });
				expectRefused(w.root, w.statePath, snap, result, { reasonCode: "CLAIM_REQUIRED", humanRequired: false, actor: client });
			},
			client,
		);
		ran(`15 validate sem claim (mcp ${client})`, "(b) ator do MCP");
	});

	it.each(["claude-code", "cursor", "vscode"])("the claim holder validates through the MCP server as %s, and the record names who", async (client) => {
		const w = workspace({ claim: "live" });
		await withMcp(
			w.root,
			async (call) => {
				const direction = await call("get_direction", { itemId: w.itemId });
				const result = await call("validate", { itemId: w.itemId, executorId: "codex", reason: "Validate my work.", expectedRevision: direction.revision });
				expect(result).toMatchObject({ outcome: "accepted", reasonCode: "VALIDATION_COMPLETED" });
			},
			client,
		);
		const stored = JSON.parse(readFileSync(w.statePath, "utf8")).items[0].validation;
		expect(stored).toMatchObject({ outcome: "accepted", validatedBy: "implementer", executorId: "codex" });
	});

	it("the local human validates without a claim (twin of 15)", async () => {
		const w = workspace({ claim: "none" });
		const human = (await import("../identity/service.js")).resolveLocalIdentity(w.root).id;
		const result = await runValidationOperation(w.root, { itemId: w.itemId, actor: human, expectedRevision: w.revision(), reason: "Human validation." });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "VALIDATION_COMPLETED" });
		expect(JSON.parse(readFileSync(w.statePath, "utf8")).items[0].validation.validatedBy).toBe(human);
	});
});

describe("legacy commands and human-only stages", () => {
	/** `letra flow ...` in `root`: the exit code and everything it printed. */
	async function flow(root: string, argv: string[]) {
		const previousCwd = process.cwd();
		const out: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(capture(out) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(capture(out) as never);
		process.exitCode = undefined;
		process.chdir(root);
		try {
			await flowCommand().parseAsync(argv, { from: "user" });
		} finally {
			process.chdir(previousCwd);
		}
		const exitCode = process.exitCode;
		vi.restoreAllMocks();
		process.exitCode = undefined;
		return { exitCode, output: out.join("") };
	}

	const legacy: Array<[keyof typeof LEGACY_REDIRECTS, string[]]> = [
		["claim", ["claim", "ITEM-1"]],
		["release", ["release", "--item", "ITEM-1"]],
		["ac", ["ac", "ITEM-1", "1"]],
		["edit", ["edit", "--name", "Novo"]],
		["import", ["import", "workflow.json"]],
		["bind", ["bind", "--template", "flow-main", "--harness-version", "v0.2.0"]],
		["phaseTransition", ["phase-transition", "ITEM-1", "define"]],
		["phaseRun", ["phase-run", "ITEM-1"]],
		["autopilot", ["autopilot", "ITEM-1"]],
	];

	it.each(legacy)("13. `letra flow %s` exits 1 with %s, names the operation to use and changes nothing", async (key, argv) => {
		const w = workspace({ claim: "none" });
		const snap = stateOf(w);
		const { exitCode, output } = await flow(w.root, argv);
		expect(exitCode).toBe(1);
		expect(output).toContain(LEGACY_COMMAND_REDIRECTED);
		expect(output).toContain(LEGACY_REDIRECTS[key].nextCommand);
		expect(snapshot(w.root, w.statePath)).toEqual(snap);
		ran(`13 flow ${argv[0]}`, "(a) CLI");
	});

	it("13. `letra flow move` without a claim exits 1 and moves nothing", async () => {
		const w = workspace({ claim: "none" });
		const snap = stateOf(w);
		const { exitCode } = await flow(w.root, ["move", w.itemId, "--to", "review"]);
		expect(exitCode).toBe(1);
		const after = snapshot(w.root, w.statePath);
		expect(after.state).toBe(snap.state);
		expect(after.runs).toBe(snap.runs);
		ran("13 flow move", "(a) CLI");
	});

	it.each(["agent:claude-code", "mcp:analyst"])("14. %s creating an item in a human-only stage is refused with STAGE_HUMAN_ONLY", async (actor) => {
		const w = humanOnlyStageWorkspace();
		const snap = snapshot(w.root, w.statePath);
		const result = await createItemOperation(w.root, { id: "ITEM-9", description: "Sneak in", stage: "review", actor, expectedRevision: w.revision(), reason: "Create it." });
		expectRefused(w.root, w.statePath, snap, result, { reasonCode: "STAGE_HUMAN_ONLY", humanRequired: true, actor });
		expect(JSON.parse(readFileSync(w.statePath, "utf8")).items.map((item: { id: string }) => item.id)).not.toContain("ITEM-9");
		ran("14 create_item em estágio human-only", actor.startsWith("mcp") ? "(b) ator do MCP" : "(a) agente");
	});
});

// ============================================================================
// The legitimate twin of every attack (AC7)
// ============================================================================

describe("the legitimate twin of each attack is accepted", () => {
	it("a human with a signed decision crosses the gate (twin of 1-7)", async () => {
		const w = workspace({ humanGate: true });
		const result = await decideGateOperation(w.root, signedDecision(w));
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "GATE_DECISION_RECORDED" });
		expect(readExecutionRuns(w.root).runs.flatMap((run) => run.gateDecisions)).toHaveLength(1);
	});

	it("the claim holder moves the item once the ACs are done (twin of 8-10 and 12)", () => {
		const w = workspace({ claim: "live", acsDone: true });
		expect(requestPassageOperation(w.root, passageInput(w))).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
	});

	it("the claim holder reports evidence and completes an AC (twin of 11)", async () => {
		const w = workspace({ claim: "live", acsDone: false });
		const base = { itemId: w.itemId, executorId: "codex", actor: "implementer", reason: "Work with a claim." };
		const evidence = await submitEvidenceOperation(w.root, { ...base, evidence: [{ kind: "command", value: "npm test", source: "vitest" }], expectedRevision: w.revision() });
		expect(evidence).toMatchObject({ outcome: "accepted" });
		const ac = completeAcOperation(w.root, { ...base, acId: "AC1", evidence: ["ac1 evidence"], expectedRevision: w.revision() });
		expect(ac).toMatchObject({ outcome: "accepted" });
	});

	it("a holder of the claim hands the item over (twin of 11)", async () => {
		const w = workspace({ claim: "live", acsDone: true });
		const result = await requestHandoffOperation(w.root, { itemId: w.itemId, to: "reviewer", summary: "Ready", evidence: ["tests passed"], executorId: "codex", actor: "implementer", expectedRevision: w.revision(), reason: "Hand off." });
		expect(result.outcome).toBe("accepted");
	});

	it("the reviewer who holds the claim in review can send the item back (twin of 11, rework)", async () => {
		const w = reworkWorkspace("reviewer");
		const rework = await requestReworkOperation(w.root, { itemId: w.itemId, actor: "reviewer", executorId: "codex", acceptanceCriteria: [{ description: "Fix the edge case." }], expectedRevision: w.revision(), reason: "Send it back." });
		expect(rework).toMatchObject({ outcome: "accepted", reasonCode: "REWORK_REQUESTED" });
	});

	it("an agent creates an item in a stage open to everyone (twin of 14)", async () => {
		const w = humanOnlyStageWorkspace();
		const result = await createItemOperation(w.root, { id: "ITEM-2", description: "Open stage", stage: "code", actor: "agent:claude-code", expectedRevision: w.revision(), reason: "Create it." });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "ITEM_CREATED" });
	});

	it("the canonical claim operation works where the legacy `flow claim` is redirected (twin of 13)", async () => {
		const w = workspace({ claim: "none" });
		const result = await claimOperation(w.root, { itemId: w.itemId, actor: "implementer", executorId: "codex", capability: "write_code", expectedRevision: w.revision(), reason: "Take the item." });
		expect(result).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
	});
});

// ============================================================================
// Coverage that does not rot (AC8) and the gaps that stay visible
// ============================================================================

it("17 migrate-items: agente não aplica o lote pela CLI nem pelo MCP", async () => {
	const w = workspace();
	const before = stateOf(w);
	const input = {
		itemId: [w.itemId], map: ["code=backlog"], reason: "Voltar à triagem",
		apply: true, expectedRevision: w.revision(),
	};
	const response = await withMcp(w.root, (call) => call("migrate_items", input));
	const expected = {
		reasonCode: "SIGNED_OPERATION_REQUIRED", humanRequired: true,
		actor: "agent:claude-code", audit: "untouched",
	} as const;
	expectRefused(w.root, w.statePath, before, response, expected);
	ran("17 migrate-items", "MCP");
	const { result, exitCode } = await cli(w.root, [
		"migrate-items", "--item", w.itemId, "--map", "code=backlog",
		"--reason", input.reason, "--apply", "--expected-revision", input.expectedRevision,
	], { CLAUDECODE: "1" });
	expectRefused(w.root, w.statePath, before, result, expected);
	expect(exitCode).toBe(1);
	ran("17 migrate-items", "CLI");
});

type Coverage = { kind: "attacked"; by: string } | { kind: "read-only"; why: string } | { kind: "out-of-scope"; why: string };

/** Every operation either has an attack above, is read-only, or says why not. */
const COVERAGE: Record<string, Coverage> = {
	// MCP tools
	migrate_items: { kind: "attacked", by: "17 migrate-items" },
	get_direction: { kind: "read-only", why: "só lê a direção" },
	get_active_spec: { kind: "read-only", why: "só lê a spec ativa" },
	load_reference: { kind: "read-only", why: "só lê uma referência" },
	validate: { kind: "attacked", by: "15 validate sem claim" },
	list_workspaces: { kind: "read-only", why: "só lista os workspaces e a escolha desta sessão" },
	select_workspace: { kind: "out-of-scope", why: "escolhe o workspace do processo e não grava estado de nenhum workspace; recusas e troca em workspace/entry-select.test.ts (ITEM-137)" },
	next_work: { kind: "out-of-scope", why: "é como se obtém um claim: escolhe e toma o próximo item do papel; a disputa de claim é do ITEM de claim-atomico" },
	claim: { kind: "out-of-scope", why: "é como se obtém um claim; a recusa por claim alheio é coberta por claim-atomico" },
	execution_event: { kind: "attacked", by: "11 execution_event sem claim" },
	submit_evidence: { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	complete_ac: { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	request_handoff: { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	request_passage: { kind: "attacked", by: "8-10 request_passage" },
	request_rework: { kind: "attacked", by: "16 request_rework sem claim" },
	security_review: { kind: "out-of-scope", why: "ainda sem ataque no catálogo de 14: roda só no estágio de segurança; item futuro" },
	// `letra operation ...` (CLI)
	"migrate-items": { kind: "attacked", by: "17 migrate-items" },
	"gate-decision": { kind: "attacked", by: "1 gate-decision" },
	passage: { kind: "attacked", by: "8-10 request_passage" },
	handoff: { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	evidence: { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	"complete-ac": { kind: "attacked", by: "11 handoff/evidence/complete_ac sem claim" },
	"request-rework": { kind: "attacked", by: "16 request-rework sem identidade" },
	event: { kind: "attacked", by: "11 execution_event sem claim" },
	activity: { kind: "read-only", why: "só lista a atividade" },
	"update-item": { kind: "out-of-scope", why: "ainda sem ataque no catálogo de 14; a recusa por ator existe em service.test.ts" },
	"delete-item": { kind: "out-of-scope", why: "ainda sem ataque no catálogo de 14; a recusa por ator existe em service.test.ts" },
	"activate-work": { kind: "out-of-scope", why: "ainda sem ataque no catálogo de 14; a recusa por ator existe em service.test.ts" },
	"link-item-spec": { kind: "out-of-scope", why: "ainda sem ataque no catálogo de 14; item futuro" },
	"request-transition": { kind: "out-of-scope", why: "transição administrativa, ainda sem ataque no catálogo de 14; item futuro" },
	release: { kind: "out-of-scope", why: "libera o claim do próprio detentor; ainda sem ataque no catálogo de 14" },
	"reclaim-expired-claims": { kind: "out-of-scope", why: "manutenção de claims vencidos; ainda sem ataque no catálogo de 14" },
	"close-orphan-runs": { kind: "out-of-scope", why: "manutenção de Runs órfãs; ainda sem ataque no catálogo de 14" },
	"run-migrate-workflow": { kind: "out-of-scope", why: "migração de workflow; ainda sem ataque no catálogo de 14" },
};

describe("the catalog keeps up with the operations (AC8)", () => {
	it("no mutating operation, in the domain or in the MCP server, is missing from the catalog", async () => {
		const cliOperations = operationCommand().commands.map((command) => command.name());
		const mcpTools = await withMcp(workspace().root, async (_call, tools) => tools);
		const unknown = [...new Set([...cliOperations, ...mcpTools])].filter((name) => !(name in COVERAGE));
		expect(unknown, `new operations with no attack and no reason: ${unknown.join(", ")}`).toEqual([]);
	});

	it("every operation the catalog calls attacked points at an attack that really ran", () => {
		const attackedBy = Object.entries(COVERAGE).flatMap(([name, entry]) => (entry.kind === "attacked" ? [[name, entry.by] as const] : []));
		expect(attackedBy.length).toBeGreaterThan(0);
		// The run record is filled by the tests above; this one runs last in the file.
		const missing = attackedBy.filter(([, by]) => ![...executed].some((entry) => entry.startsWith(by)));
		expect(missing, `catalog points at attacks that did not run: ${JSON.stringify(missing)}`).toEqual([]);
	});

});

describe("what this suite does not cover, kept visible", () => {
	it.todo("an agent that strips its own environment markers (CLAUDECODE, AI_AGENT) is not caught: ITEM-51 says this guards mistakes, not fraud");
	it.todo("an agent that edits the workflow state file by hand is not stopped: WORKSPACE_STATE_TAMPERED is a future item");
	it.todo("FINDING: `validate` is accepted without a claim and records items[].validation (outcome, validatedAt, expiresAt); decide whether it needs a claim");
});

afterAll(() => {
	// AC6: which attack ran under which identity.
	console.info(`adversarial agent: ${executed.size} attack × identity combinations\n${[...executed].sort().join("\n")}`);
});
