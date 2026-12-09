import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { activateWorkOperation, claimOperation, submitEvidenceOperation, type OperationResult } from "./service.js";
import { fixtureDir } from "../test/workspace-fixture.js";

// Spec recusas-que-ensinam: every refusal names its real cause and the next
// command; steps that belong to a human are flagged instead of handed to the agent.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FixtureOptions {
	/** Write the harness the workflow template points to. */
	harness?: boolean;
	/** Give the Design stage a role. */
	designRole?: boolean;
	/** Roles of the Design stage besides `analyst` (all with `write_spec`). */
	extraDesignRoles?: string[];
	itemStage?: string;
}

function activationFixture({ harness = true, designRole = true, extraDesignRoles = [], itemStage = "backlog" }: FixtureOptions = {}): string {
	const root = mkdtempSync(join(tmpdir(), "letra-refusal-guidance-"));
	roots.push(root);
	mkdirSync(join(fixtureDir(root), "identity"), { recursive: true });
	writeFileSync(join(fixtureDir(root), "identity", "local.json"), JSON.stringify({ id: "human:owner", osUser: "owner", hostname: "test-host", createdAt: new Date().toISOString() }));
	writeFileSync(join(fixtureDir(root), "workflow.json"), JSON.stringify({
		version: "1.0", name: "Refusals", createdAt: "2026-11-24T00:00:00.000Z", updatedAt: "2026-11-24T00:00:00.000Z",
		template: "controlled-flow", harnessVersion: "v0.2.0",
		stages: [{ id: "backlog", name: "Backlog", order: 0, zone: "todo" }, { id: "design", name: "Design", order: 1, zone: "doing" }],
		items: [{ id: "ITEM-1", description: "Refusal subject", stage: itemStage, createdAt: "2026-11-24T00:00:00.000Z" }],
		tools: [],
	}, null, 2));
	if (harness) {
		const dir = join(fixtureDir(root), "harness", "v0.2.0");
		mkdirSync(join(dir, "flows"), { recursive: true });
		mkdirSync(join(dir, "roles"), { recursive: true });
		mkdirSync(join(dir, "gates"), { recursive: true });
		const designRoles = designRole ? ["analyst", ...extraDesignRoles] : [];
		const designAgents = designRoles.length ? designRoles.map((role) => `\n      - ${role}`).join("") : " []";
		for (const extra of extraDesignRoles)
			writeFileSync(join(dir, "roles", `${extra}.yaml`), `id: ${extra}\nlabel: ${extra}\ndescription: test\nallowedStages:\n  - design\ncapabilities:\n  - write_spec\n`);
		writeFileSync(join(dir, "flows", "controlled-flow.yaml"), `id: controlled-flow\nversion: 1\nname: Controlled\ndescription: test\ndefaultPolicy: default\nstages:\n  - id: backlog\n    name: Backlog\n    order: 0\n    description: queued\n    agents: []\n    gate: null\n  - id: design\n    name: Design\n    order: 1\n    description: define\n    agents:${designAgents}\n    gate: null\n`);
		writeFileSync(join(dir, "roles", "analyst.yaml"), "id: analyst\nlabel: Analyst\ndescription: test\nallowedStages:\n  - design\ncapabilities:\n  - write_spec\n");
	}
	return root;
}

/** Follows the canonical path an agent takes: the stale refusal carries the revision to retry with. */
async function activate(root: string, itemId = "ITEM-1"): Promise<OperationResult> {
	const input = { itemId, actor: "human:owner", reason: "Prioridade confirmada." };
	const probe = await activateWorkOperation(root, { ...input, expectedRevision: "sha256:unknown" });
	expect(probe.reasonCode).toBe("DIRECTION_STALE");
	return activateWorkOperation(root, { ...input, expectedRevision: probe.beforeRevision });
}

describe("AC1 — activation names the real cause", () => {
	it("still activates a backlog item when the flow loads", async () => {
		expect(await activate(activationFixture())).toMatchObject({ outcome: "accepted", reasonCode: "WORK_ACTIVATED" });
	});

	it("reports an unloaded harness as FLOW_NOT_LOADED instead of a backlog rule", async () => {
		const result = await activate(activationFixture({ harness: false }));
		// ITEM-45 AC8: a human-required refusal carries no executable command; the diagnosis stays in the text.
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "FLOW_NOT_LOADED", humanRequired: true });
		expect(result.nextCommand).toBeUndefined();
		expect(result.recoveryActions).toContain("Comando para o humano: letra doctor");
		expect(result.reason).toContain("v0.2.0");
	});

	it("reports a missing item as ITEM_NOT_FOUND without blaming the flow", async () => {
		const result = await activate(activationFixture(), "ITEM-404");
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ITEM_NOT_FOUND", humanRequired: true });
		expect(result.nextCommand).toBeUndefined();
		expect(result.recoveryActions).toContain("Comando para o humano: letra flow backlog list");
		expect(result.reason).toContain("ITEM-404");
	});

	it("names the current stage of an item that is already active", async () => {
		const result = await activate(activationFixture({ itemStage: "design" }));
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "ACTIVATION_NOT_ALLOWED", nextCommand: "letra direction --item ITEM-1 --json" });
		expect(result.reason).toContain('"design"');
	});

	it("reports a loaded flow without any staffed stage as NO_INITIAL_STAGE", async () => {
		const result = await activate(activationFixture({ designRole: false }));
		expect(result).toMatchObject({ outcome: "rejected", reasonCode: "NO_INITIAL_STAGE", humanRequired: true });
	});
});

function setHandoff(root: string, handoff: Record<string, unknown>): void {
	const path = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(path, "utf8"));
	workflow.items[0].handoff = handoff;
	writeFileSync(path, JSON.stringify(workflow, null, 2));
}

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function claim(root: string, actor: string, capability: string, expectedRevision?: string): Promise<OperationResult> {
	const input = { itemId: "ITEM-1", executorId: "codex", reason: "Assume o item", actor, capability };
	if (expectedRevision) return claimOperation(root, { ...input, expectedRevision });
	const probe = await claimOperation(root, { ...input, expectedRevision: "sha256:unknown" });
	expect(probe.reasonCode).toBe("DIRECTION_STALE");
	return claimOperation(root, { ...input, expectedRevision: probe.beforeRevision });
}

/** Reads one `--flag value` from a suggested command. */
function flag(command: string | undefined, name: string): string {
	const match = command?.match(new RegExp(`--${name} (\\S+)`));
	expect(match, `${name} in ${command}`).toBeTruthy();
	return match?.[1] ?? "";
}

/** AC8: running the suggested claim is not refused for the same cause. */
async function followSuggestedClaim(root: string, refusal: OperationResult): Promise<OperationResult> {
	expect(refusal.nextCommand).toMatch(/^letra operation claim ITEM-1 /);
	expect(flag(refusal.nextCommand, "expected-revision")).toBe(refusal.afterRevision);
	return claim(root, flag(refusal.nextCommand, "actor"), flag(refusal.nextCommand, "capability"), flag(refusal.nextCommand, "expected-revision"));
}

describe("AC2 — claim names the accepted actor", () => {
	it("lists the stage roles and suggests the claim that is accepted", async () => {
		const root = activationFixture({ itemStage: "design" });
		const refusal = await claim(root, "designer", "write_spec");
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_NOT_ALLOWED", humanRequired: false });
		expect(refusal.reason).toContain("analyst");
		expect(await followSuggestedClaim(root, refusal)).toMatchObject({ outcome: "accepted" });
	});

	it("points to the recipient of an active handoff", async () => {
		const root = activationFixture({ itemStage: "design" });
		setHandoff(root, { from: "human:owner", to: "analyst", summary: "start", evidence: [], timestamp: minutesFromNow(0), expiresAt: minutesFromNow(30) });
		const refusal = await claim(root, "reviewer", "write_spec");
		expect(refusal).toMatchObject({ reasonCode: "ACTOR_NOT_ALLOWED" });
		expect(refusal.reason).toContain("--actor analyst");
		expect(await followSuggestedClaim(root, refusal)).toMatchObject({ outcome: "accepted" });
	});
});

describe("AC3 — claim names the accepted capability", () => {
	it("explains the role vocabulary when an executor capability is sent", async () => {
		const root = activationFixture({ itemStage: "design" });
		const refusal = await claim(root, "analyst", "design");
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "CAPABILITY_INVALID" });
		expect(refusal.reason).toContain("write_spec");
		expect(refusal.reason).toContain("registro de executores");
		expect(flag(refusal.nextCommand, "capability")).toBe("write_spec");
		expect(await followSuggestedClaim(root, refusal)).toMatchObject({ outcome: "accepted" });
	});
});

// ITEM-56 (spec handoff-vencido-ainda-vale): expiry ends the reservation, not
// the handoff. Supersedes the ITEM-28 refusal for the recipient.
describe("ITEM-56 — an expired handoff still holds", () => {
	const readHandoff = (root: string) => JSON.parse(readFileSync(join(fixtureDir(root), "workflow.json"), "utf8")).items[0].handoff;

	it("AC1/AC4: the recipient takes it late, without rollback, and the lateness is recorded", async () => {
		const root = activationFixture({ itemStage: "design" });
		setHandoff(root, { from: "human:owner", to: "analyst", summary: "start", evidence: [], timestamp: minutesFromNow(-60), expiresAt: minutesFromNow(-30) });
		const late = await claim(root, "analyst", "write_spec");
		expect(late).toMatchObject({ outcome: "accepted", reasonCode: "CLAIM_ACCEPTED" });
		const handoff = readHandoff(root);
		expect(handoff).toMatchObject({ status: "accepted", lateAcceptance: true });
		expect(handoff.lateByMinutes).toBeGreaterThanOrEqual(29);
		expect(Date.parse(handoff.acceptedAt)).toBeGreaterThan(Date.parse(handoff.expiresAt));
	});

	it("AC1: an on-time acceptance is not marked late", async () => {
		const root = activationFixture({ itemStage: "design" });
		setHandoff(root, { from: "human:owner", to: "analyst", summary: "start", evidence: [], timestamp: minutesFromNow(0), expiresAt: minutesFromNow(30) });
		expect(await claim(root, "analyst", "write_spec")).toMatchObject({ outcome: "accepted" });
		const handoff = readHandoff(root);
		expect(handoff).toMatchObject({ status: "accepted" });
		expect(handoff.lateAcceptance).toBeUndefined();
	});

	it("AC2: the reservation holds until expiry, then another stage role may claim", async () => {
		const reserved = activationFixture({ itemStage: "design", extraDesignRoles: ["architect"] });
		setHandoff(reserved, { from: "human:owner", to: "analyst", summary: "start", evidence: [], timestamp: minutesFromNow(0), expiresAt: minutesFromNow(30) });
		expect(await claim(reserved, "architect", "write_spec")).toMatchObject({ outcome: "rejected", reasonCode: "ACTOR_NOT_ALLOWED" });

		const lapsed = activationFixture({ itemStage: "design", extraDesignRoles: ["architect"] });
		setHandoff(lapsed, { from: "human:owner", to: "analyst", summary: "start", evidence: [], timestamp: minutesFromNow(-60), expiresAt: minutesFromNow(-30) });
		expect(await claim(lapsed, "architect", "write_spec")).toMatchObject({ outcome: "accepted" });
	});

	it("AC3: an expired handoff to a human is not handed over to an agent", async () => {
		const root = activationFixture({ itemStage: "design" });
		setHandoff(root, { from: "analyst", to: "human", summary: "awaiting approval", evidence: [], timestamp: minutesFromNow(-60), expiresAt: minutesFromNow(-30) });
		const refusal = await claim(root, "analyst", "write_spec");
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "HANDOFF_EXPIRED", humanRequired: true });
		expect(refusal.reason).toContain("aguarda decisão de human");
	});
});

describe("AC4 — every refusal carries the next command", () => {
	it("DIRECTION_STALE points to the direction the operation compares", async () => {
		const root = activationFixture({ itemStage: "design" });
		const refusal = await claimOperation(root, { itemId: "ITEM-1", executorId: "codex", reason: "x", actor: "analyst", capability: "write_spec", expectedRevision: "sha256:unknown" });
		expect(refusal).toMatchObject({ reasonCode: "DIRECTION_STALE", nextCommand: "letra direction --item ITEM-1 --json", humanRequired: false });
	});

	it("CLAIM_REQUIRED suggests the claim of the stage role, and following it is accepted", async () => {
		const root = activationFixture({ itemStage: "design" });
		const input = { itemId: "ITEM-1", executorId: "codex", reason: "Evidencia", actor: "analyst", evidence: [{ kind: "command" as const, value: "npm test", source: "local" }] };
		const probe = await submitEvidenceOperation(root, { ...input, expectedRevision: "sha256:unknown" });
		const refusal = await submitEvidenceOperation(root, { ...input, expectedRevision: probe.beforeRevision });
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "CLAIM_REQUIRED", humanRequired: false });
		expect(flag(refusal.nextCommand, "actor")).toBe("analyst");
		expect(flag(refusal.nextCommand, "capability")).toBe("write_spec");
		expect(await followSuggestedClaim(root, refusal)).toMatchObject({ outcome: "accepted" });
	});
});
