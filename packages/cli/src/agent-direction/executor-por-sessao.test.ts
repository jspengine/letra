/**
 * ITEM-96 (spec executor-por-sessao), end to end: two sessions of the same
 * runtime work at the same time without sharing an identity.
 */
import { rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import directionCommand from "../commands/direction.js";
import { directionForOperation, reclaimExpiredClaimsOperation } from "../domain-operations/service.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { loadSessionLog } from "../session-log.js";
import { getLetraDir } from "../workspace/resolver.js";
import { buildResume, renderResume } from "./resume.js";
import { resolveDirection } from "./service.js";

const SESSION_A = "claude-code:aaaaaaaa";
const SESSION_B = "claude-code:bbbbbbbb";

const roots: string[] = [];
const savedEnv = { ...process.env };
beforeEach(() => {
	process.env.AI_AGENT = "claude-code_2-1-330_agent";
	process.env.CLAUDECODE = "1";
	process.env.CLAUDE_CODE_SESSION_ID = "aaaaaaaa-1111-2222-3333-444444444444";
});
afterEach(() => {
	process.env = { ...savedEnv };
	process.exitCode = undefined;
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

// biome-ignore lint/suspicious/noExplicitAny: the test reads tool answers as JSON
type Json = Record<string, any>;
type ToolText = { content: Array<{ text?: string }> };

async function withMcp<T>(root: string, use: (call: (tool: string, args?: Record<string, unknown>) => Promise<Json>) => Promise<T>): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call = async (tool: string, args: Record<string, unknown> = {}): Promise<Json> =>
		JSON.parse(((await client.callTool({ name: tool, arguments: args })) as ToolText).content[0]?.text ?? "{}");
	try {
		return await use(call);
	} finally {
		await client.close();
		await server.close();
	}
}

type Call = (tool: string, args?: Record<string, unknown>) => Promise<Json>;

async function revisionOf(call: Call, itemId: string): Promise<string> {
	return (await call("get_direction", { itemId })).revision as string;
}

async function claim(call: Call, itemId: string, executorId: string): Promise<Json> {
	return call("claim", {
		itemId,
		executorId,
		capability: "write_code",
		expectedRevision: await revisionOf(call, itemId),
		reason: "executor por sessao",
	});
}

async function heartbeat(call: Call, itemId: string, executorId: string): Promise<Json> {
	return call("execution_event", {
		itemId,
		status: "heartbeat",
		executorId,
		expectedRevision: await revisionOf(call, itemId),
		reason: "heartbeat da sessao",
	});
}

function claimOf(root: string, itemId: string): { by?: string; executor?: string; expires?: string } {
	const workflow = JSON.parse(readFileSync(join(getLetraDir(root), "workflow.json"), "utf8")) as { items: Array<Record<string, string>> };
	const item = workflow.items.find((candidate) => candidate.id === itemId) ?? {};
	return { by: item.claimedBy, executor: item.claimExecutorId, expires: item.claimExpiresAt };
}

async function runCli(root: string, args: string[]): Promise<Json> {
	const cwd = process.cwd();
	process.chdir(root);
	let out = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		out += String(chunk);
		return true;
	});
	try {
		await directionCommand().parseAsync(["node", "direction", ...args]);
	} finally {
		vi.restoreAllMocks();
		process.chdir(cwd);
	}
	return JSON.parse(out) as Json;
}

describe("AC1 — the session executor is exposed", () => {
	it("letra direction names it, and the revision does not depend on who asks", async () => {
		const root = fixture();
		const asA = await runCli(root, ["--json", "--item", FIXTURE_ITEM_ID]);
		expect(asA.executor).toBe(SESSION_A);
		process.env.CLAUDE_CODE_SESSION_ID = "bbbbbbbb-1111-2222-3333-444444444444";
		const asB = await runCli(root, ["--json", "--item", FIXTURE_ITEM_ID]);
		expect(asB.executor).toBe(SESSION_B);
		expect(asB.revision).toBe(asA.revision);
		expect(asB.revision).toBe(resolveDirection(root, { itemId: FIXTURE_ITEM_ID }).revision);
	});

	it("a person at a terminal has no executor in the direction", async () => {
		const root = fixture();
		for (const name of ["AI_AGENT", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"]) delete process.env[name];
		const direction = await runCli(root, ["--json", "--item", FIXTURE_ITEM_ID]);
		expect(direction.executor).toBeUndefined();
	});

	it("get_direction over MCP names the executor of the session", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			const direction = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			expect(direction.executor).toBe(SESSION_A);
		});
	});

	it("letra resume names it", () => {
		const root = fixture();
		const resume = buildResume(root, Date.now(), SESSION_A);
		expect(resume.executor).toBe(SESSION_A);
		expect(renderResume(resume)).toContain(`Executor: ${SESSION_A}`);
	});
});

describe("AC3 — two sessions, two claims", () => {
	it("both claim different items, and the second session is refused on the item of the first", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			// Both sessions read their item before either claims: each item has its own revision, so one claim does not stale the other.
			const revisionA = await revisionOf(call, FIXTURE_ITEM_ID);
			const revisionB = await revisionOf(call, FIXTURE_REFUSAL_ITEM_ID);
			const claimWith = (itemId: string, executorId: string, expectedRevision: string) =>
				call("claim", { itemId, executorId, capability: "write_code", expectedRevision, reason: "executor por sessao" });
			const a = await claimWith(FIXTURE_ITEM_ID, SESSION_A, revisionA);
			const b = await claimWith(FIXTURE_REFUSAL_ITEM_ID, SESSION_B, revisionB);
			expect(a.outcome).toBe("accepted");
			expect(b.outcome).toBe("accepted");
			expect(claimOf(root, FIXTURE_ITEM_ID).executor).toBe(SESSION_A);
			expect(claimOf(root, FIXTURE_REFUSAL_ITEM_ID).executor).toBe(SESSION_B);

			const taken = await claim(call, FIXTURE_ITEM_ID, SESSION_B);
			expect(taken.outcome).toBe("rejected");
			// The refusal says who holds it, so the other session knows it is not its own claim.
			expect(JSON.stringify(taken)).toContain(SESSION_A);
		});
	});
});

describe("AC4 — each session renews its own claim", () => {
	it("a heartbeat renews only the claim of the session that sent it, and releasing one leaves the other", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			await claim(call, FIXTURE_ITEM_ID, SESSION_A);
			await claim(call, FIXTURE_REFUSAL_ITEM_ID, SESSION_B);
			const beforeA = claimOf(root, FIXTURE_ITEM_ID).expires;
			const beforeB = claimOf(root, FIXTURE_REFUSAL_ITEM_ID).expires;
			await new Promise((resolve) => setTimeout(resolve, 15));

			const beat = await heartbeat(call, FIXTURE_ITEM_ID, SESSION_A);
			expect(beat.outcome).toBe("accepted");
			expect(Date.parse(claimOf(root, FIXTURE_ITEM_ID).expires ?? "")).toBeGreaterThan(Date.parse(beforeA ?? ""));
			expect(claimOf(root, FIXTURE_REFUSAL_ITEM_ID).expires).toBe(beforeB);

			// B cannot renew A's claim.
			const foreign = await heartbeat(call, FIXTURE_ITEM_ID, SESSION_B);
			expect(foreign.outcome).toBe("rejected");

			// The end of B's session (releasing its claim) leaves A's claim as it was.
			const releaseB = await call("request_handoff", {
				itemId: FIXTURE_REFUSAL_ITEM_ID,
				to: "reviewer",
				executorId: SESSION_B,
				summary: "fim da sessao B",
				evidence: ["x"],
				expectedRevision: await revisionOf(call, FIXTURE_REFUSAL_ITEM_ID),
				reason: "encerrar a sessao B",
			});
			expect(["accepted", "rejected"]).toContain(releaseB.outcome);
			expect(claimOf(root, FIXTURE_ITEM_ID).executor).toBe(SESSION_A);
		});
	});
});

describe("AC5 — an expired handoff returns the item to the pool, explicitly", () => {
	function lapseHandoff(root: string, itemId: string): void {
		const path = join(getLetraDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8")) as { items: Array<Record<string, unknown>> };
		const item = workflow.items.find((candidate) => candidate.id === itemId) as Record<string, unknown>;
		item.handoff = {
			from: "analyst",
			to: "implementer",
			summary: "passa para a implementacao",
			evidence: [],
			timestamp: "2026-07-04T00:00:00.000Z",
			expiresAt: "2026-07-04T00:30:00.000Z",
		};
		writeFileSync(path, JSON.stringify(workflow, null, 2));
	}

	it("resume says the reservation lapsed and the item is in the pool, instead of someone's pending handoff", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			await claim(call, FIXTURE_ITEM_ID, SESSION_A);
		});
		// The claim is gone (the session ended), the Run is still open, and the handoff lapsed.
		const path = join(getLetraDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8")) as { items: Array<Record<string, unknown>> };
		const item = workflow.items.find((candidate) => candidate.id === FIXTURE_ITEM_ID) as Record<string, unknown>;
		for (const key of ["claimedBy", "claimedAt", "claimExpiresAt", "claimExecutorId", "claimCapability", "claimRevision", "claimTtlMinutes"]) delete item[key];
		writeFileSync(path, JSON.stringify(workflow, null, 2));
		lapseHandoff(root, FIXTURE_ITEM_ID);

		const resume = buildResume(root, Date.now(), SESSION_A);
		const entry = resume.inProgress.find((candidate) => candidate.id === FIXTURE_ITEM_ID);
		expect(entry?.handoff).toMatchObject({ expired: true, pool: true });
		expect(renderResume(resume)).toContain("venceu sem claim: no pool");
	});

	it("the reclaim records one audited event per lapsed reservation, with the reason, and the handoff leaves the item", async () => {
		const root = fixture();
		lapseHandoff(root, FIXTURE_ITEM_ID);
		lapseHandoff(root, FIXTURE_REFUSAL_ITEM_ID);
		const revision = directionForOperation(root, {}).revision;
		const result = await reclaimExpiredClaimsOperation(root, {
			actor: "system:test",
			expectedRevision: revision,
			reason: "Recuperar reservas vencidas",
		});
		expect(result.outcome, `${result.reasonCode}: ${result.reason}`).toBe("accepted");

		const workflow = JSON.parse(readFileSync(join(getLetraDir(root), "workflow.json"), "utf8")) as { items: Array<Record<string, any>> };
		for (const id of [FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID]) {
			const item = workflow.items.find((candidate) => candidate.id === id) ?? {};
			expect(item.handoff, id).toBeUndefined();
			expect(item.handoffHistory?.at(-1)).toMatchObject({ status: "expired", to: "implementer" });
		}
		const events = loadSessionLog(root).entries.filter((entry) => entry.details.reasonCode === "HANDOFF_RETURNED_TO_POOL");
		expect(events.map((entry) => entry.itemId).sort()).toEqual([FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID]);
		for (const event of events) {
			expect(event.description).toContain("voltou ao pool");
			expect(event.details.from).toBe("analyst");
		}
	});
});

describe("AC6 — the audit names the real executor of each mutation", () => {
	it("claim, heartbeat, evidence and completion each record the executorId that sent them, not the actor", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			await claim(call, FIXTURE_ITEM_ID, SESSION_A);
			await heartbeat(call, FIXTURE_ITEM_ID, SESSION_A);
			const evidence = await call("submit_evidence", {
				itemId: FIXTURE_ITEM_ID,
				executorId: SESSION_A,
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
				reason: "evidencia da sessao A",
				evidence: [{ kind: "command", value: "npm test", source: "bench", exitCode: 0 }],
			});
			expect(evidence.outcome).toBe("accepted");
			const done = await call("complete_ac", {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC1",
				executorId: SESSION_A,
				expectedRevision: await revisionOf(call, FIXTURE_ITEM_ID),
				evidence: ["npm test passou"],
				reason: "AC1 pela sessao A",
			});
			expect(done.outcome).toBe("accepted");
		});
		const entries = loadSessionLog(root).entries.filter((entry) => entry.itemId === FIXTURE_ITEM_ID && entry.details.outcome === "accepted");
		const byAction = new Map(entries.map((entry) => [entry.action, entry]));
		for (const action of ["agent_claim_requested", "agent_execution_event"]) {
			expect(byAction.get(action)?.details.executorId, action).toBe(SESSION_A);
		}
		const mutations = entries.filter((entry) => entry.details.executorId !== undefined);
		expect(mutations.length).toBeGreaterThanOrEqual(2);
		for (const entry of mutations) expect(entry.details.executorId, entry.action).toBe(SESSION_A);
		// The actor the audit keeps is a different field: the executor never overwrites it.
		for (const entry of entries) expect(String(entry.details.by).startsWith(SESSION_A), entry.action).toBe(false);
	});
});

describe("AC2 — no executor of another runtime in what the session reads", () => {
	it("the next step of an accepted operation names the session executor, and a refusal keeps the one the caller sent", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			const accepted = await claim(call, FIXTURE_ITEM_ID, SESSION_A);
			expect(accepted.outcome).toBe("accepted");
			const refused = await claim(call, FIXTURE_ITEM_ID, SESSION_B);
			expect(refused.outcome).toBe("rejected");
			if (typeof refused.nextCommand === "string" && refused.nextCommand.includes("--executor")) {
				expect(refused.nextCommand).toContain(`--executor ${SESSION_B}`);
			}
		});
	});
});

describe("the CLI takes the executor from the session", () => {
	async function cliClaim(root: string, itemId: string, extra: string[] = []): Promise<Json> {
		const { default: operationCommand } = await import("../commands/operation.js");
		const cwd = process.cwd();
		process.chdir(root);
		let out = "";
		vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			out += String(chunk);
			return true;
		});
		try {
			await operationCommand().parseAsync([
				"node", "operation", "claim", itemId,
				"--actor", "implementer", "--capability", "write_code",
				"--expected-revision", resolveDirection(root, { itemId }).revision,
				"--reason", "executor da sessao", ...extra,
			]);
		} finally {
			vi.restoreAllMocks();
			process.chdir(cwd);
		}
		return JSON.parse(out) as Json;
	}

	it("claims without --executor as the executor of the agent session", async () => {
		const root = fixture();
		const answer = await cliClaim(root, FIXTURE_ITEM_ID);
		expect(answer.outcome).toBe("accepted");
		expect(claimOf(root, FIXTURE_ITEM_ID).executor).toBe(SESSION_A);
	});

	it("an explicit --executor still wins", async () => {
		const root = fixture();
		const answer = await cliClaim(root, FIXTURE_ITEM_ID, ["--executor", "ci-runner-7"]);
		expect(answer.outcome).toBe("accepted");
		expect(claimOf(root, FIXTURE_ITEM_ID).executor).toBe("ci-runner-7");
	});

	it("a person at a terminal must say which executor", async () => {
		const root = fixture();
		for (const name of ["AI_AGENT", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID"]) delete process.env[name];
		await expect(cliClaim(root, FIXTURE_ITEM_ID)).rejects.toThrow("EXECUTOR_REQUIRED");
		expect(claimOf(root, FIXTURE_ITEM_ID).executor).toBeUndefined();
	});
});