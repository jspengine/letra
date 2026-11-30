/**
 * ITEM-92: an operation answers with the result, the new revision, the next
 * pending criterion and the next command, not with the whole direction.
 * The direction stays in the DOMAIN result (the dispatcher reads it); the
 * surfaces (CLI `printJson`, MCP `jsonText`) print the compact projection.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import { printJson } from "../commands/operation.js";
import { getLetraDir } from "../workspace/resolver.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { claimOperation, completeAcOperation } from "./service.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DIRECTION_KEYS = ["nextDirection", "operations", "gates", "references", "prohibitions"];
type Body = Record<string, any>; // biome-ignore lint/suspicious/noExplicitAny: parsed JSON
type Call = (tool: string, args: Record<string, unknown>) => Promise<Body>;

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

const revisionOf = (root: string, itemId: string) =>
	resolveFallbackDirection(root, { itemId }).revision;

/** What `printJson` writes to stdout for a domain result. */
function cliBody(value: unknown): Body {
	const writes: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		writes.push(String(chunk));
		return true;
	});
	printJson(value);
	vi.restoreAllMocks();
	return JSON.parse(writes.join(""));
}

async function mcpSession<T>(root: string, use: (call: Call) => Promise<T>): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call: Call = async (tool, args) =>
		JSON.parse(
			(
				(await client.callTool({ name: tool, arguments: args })) as {
					content: Array<{ text?: string }>;
				}
			).content[0]?.text ?? "{}",
		);
	try {
		return await use(call);
	} finally {
		await client.close();
		await server.close();
	}
}

function expectNoDirection(body: Body, label: string): void {
	for (const key of DIRECTION_KEYS) expect(body, `${label} has ${key}`).not.toHaveProperty(key);
	expect(body.outcome, label).toBeTypeOf("string");
	expect(body.afterRevision, label).toBeTypeOf("string");
	expect(body.beforeRevision, label).toBeTypeOf("string");
	expect(body.auditId, label).toBeTypeOf("string");
}

describe("AC1: responses carry no direction, through the CLI", () => {
	it("claim, complete_ac, submit_evidence, request_handoff and a refusal", async () => {
		const root = fixture();
		const base = {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "t",
			reason: "t",
		};
		const { submitEvidenceOperation, requestHandoffOperation } = await import("./service.js");
		const claim = await claimOperation(root, {
			...base,
			capability: "write_code",
			ttlMinutes: 60,
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		// the domain result still has the direction (the dispatcher reads it)
		expect(claim.nextDirection.item?.id).toBe(FIXTURE_ITEM_ID);
		expectNoDirection(cliBody(claim), "claim");

		const evidence = await submitEvidenceOperation(root, {
			...base,
			evidence: [{ kind: "command", value: "npm test", source: "vitest" }],
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(evidence.outcome).toBe("accepted");
		expectNoDirection(cliBody(evidence), "submit_evidence");

		const done = completeAcOperation(root, {
			...base,
			acId: "AC1",
			evidence: ["ok"],
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(done.outcome).toBe("accepted");
		const doneBody = cliBody(done);
		expectNoDirection(doneBody, "complete_ac");
		expect(doneBody.next.pendingAC.id).toBe("AC2");

		const handoff = await requestHandoffOperation(root, {
			...base,
			to: "reviewer",
			summary: "s",
			evidence: ["ok"],
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expectNoDirection(cliBody(handoff), "request_handoff");

		const refusal = completeAcOperation(root, {
			itemId: FIXTURE_REFUSAL_ITEM_ID,
			acId: "AC1",
			actor: "implementer",
			evidence: ["x"],
			reason: "t",
			expectedRevision: revisionOf(root, FIXTURE_REFUSAL_ITEM_ID),
		});
		expect(refusal.outcome).toBe("rejected");
		const refusalBody = cliBody(refusal);
		expectNoDirection(refusalBody, "refusal");
		expect(refusalBody.nextCommand).toBeTypeOf("string");
		expect(refusalBody.recoveryActions).toBeDefined();
		expect(process.exitCode).toBe(1);
	}, 120_000);
});

describe("AC1/AC3: responses carry no direction, through MCP, and are enough to finish an item", () => {
	it("an agent finishes the item using only the responses (no get_direction between ACs)", async () => {
		const root = fixture();
		await mcpSession(root, async (call) => {
			const base = { itemId: FIXTURE_ITEM_ID, executorId: "claude-code", reason: "mcp" };
			let revision = (await call("get_direction", { itemId: FIXTURE_ITEM_ID }))
				.revision as string;
			const claim = await call("claim", {
				...base,
				capability: "write_code",
				expectedRevision: revision,
			});
			expectNoDirection(claim, "claim");
			expect(claim.outcome).toBe("accepted");
			expect(claim.next.stage).toBeTypeOf("string");
			expect(claim.next.pendingAC.id).toBe("AC1");
			revision = claim.afterRevision;

			const evidence = await call("submit_evidence", {
				...base,
				evidence: [{ kind: "command", value: "npm test", source: "vitest" }],
				expectedRevision: revision,
			});
			expectNoDirection(evidence, "submit_evidence");
			expect(evidence.outcome).toBe("accepted");
			revision = evidence.afterRevision;

			let pending: string | undefined = claim.next.pendingAC.id;
			const done: string[] = [];
			while (pending) {
				const ac = await call("complete_ac", {
					...base,
					acId: pending,
					evidence: ["ok"],
					expectedRevision: revision,
				});
				expectNoDirection(ac, `complete_ac ${pending}`);
				expect(ac.outcome, JSON.stringify(ac)).toBe("accepted");
				done.push(pending);
				revision = ac.afterRevision;
				pending = ac.next.pendingAC?.id;
				if (done.length > 10) throw new Error("loop");
			}
			expect(done).toEqual(["AC1", "AC2"]);

			const handoff = await call("request_handoff", {
				...base,
				to: "reviewer",
				summary: "done",
				evidence: ["ok"],
				expectedRevision: revision,
			});
			expectNoDirection(handoff, "request_handoff");
			expect(handoff.outcome).toBe("accepted");
		});
	}, 120_000);

	it("a refusal carries nextCommand and no direction", async () => {
		const root = fixture();
		await mcpSession(root, async (call) => {
			const refusal = await call("complete_ac", {
				itemId: FIXTURE_REFUSAL_ITEM_ID,
				acId: "AC1",
				evidence: ["x"],
				reason: "t",
				expectedRevision: revisionOf(root, FIXTURE_REFUSAL_ITEM_ID),
			});
			expect(refusal.outcome).toBe("rejected");
			expectNoDirection(refusal, "refusal");
			expect(refusal.nextCommand).toBeTypeOf("string");
		});
	}, 120_000);

	it("CLI and MCP print the same shape for the same operation", async () => {
		const a = fixture();
		const b = fixture();
		const input = (root: string) => ({
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "claude-code",
			capability: "write_code",
			reason: "same",
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		const cli = cliBody(await claimOperation(a, input(a)));
		const mcp = await mcpSession(b, (call) => call("claim", input(b)));
		expect(Object.keys(mcp).sort()).toEqual(Object.keys(cli).sort());
		expect(Object.keys(mcp.next).sort()).toEqual(Object.keys(cli.next).sort());
	}, 120_000);
});

describe("AC4: security_review returns a summary and a reference", () => {
	it("is under 2 KB, has decision/reasonCode/findings/reportRef and no report", () => {
		const root = fixture();
		const direction = resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID });
		const reference = {
			path: `reports/security/${FIXTURE_ITEM_ID}.json`,
			sha256: "a".repeat(64),
			reportFingerprint: "b".repeat(64),
		};
		// a report as large as the real ones (~113 KB), with findings and scanner evidence
		const report = {
			decision: "needs-review",
			reasonCode: "SECURITY_SCOPED_FINDINGS",
			findings: Array.from({ length: 40 }, (_, i) => ({
				id: `f${i}`,
				message: "x".repeat(200),
			})),
			blockingFindings: [],
			scannerEvidence: "y".repeat(100_000),
		};
		const review = {
			outcome: "rejected",
			auditId: "log-1",
			beforeRevision: direction.revision,
			afterRevision: direction.revision,
			reasonCode: "SECURITY_SCOPED_FINDINGS",
			reason: "scan",
			nextDirection: direction,
			securityReview: report,
			securitySummary: {
				decision: "needs-review",
				reasonCode: "SECURITY_SCOPED_FINDINGS",
				findings: 40,
				blockingFindings: 0,
				generatedAt: "2026-11-30T00:00:00.000Z",
				reference,
			},
		};
		const text = JSON.stringify(cliBody(review), null, 2);
		expect(Buffer.byteLength(text)).toBeLessThan(2048);
		const body = JSON.parse(text);
		expect(body.securityReview).toEqual({
			decision: "needs-review",
			reasonCode: "SECURITY_SCOPED_FINDINGS",
			findings: 40,
			reportRef: reference,
		});
		expect(text).not.toContain("scannerEvidence");
		expect(body).not.toHaveProperty("securitySummary");
		expectNoDirection(body, "security_review");
	});
});

describe("AC6: audit and idempotency keep the compact form; replay answers the same", () => {
	it("the store holds no direction and a replay prints the same compact response", async () => {
		const root = fixture();
		const input = {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "t",
			capability: "write_code",
			ttlMinutes: 60,
			reason: "t",
			idempotencyKey: "claim-1",
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		};
		const first = await claimOperation(root, input);
		expect(first.outcome).toBe("accepted");
		const stored = readFileSync(
			join(getLetraDir(root), "operations", "idempotency.json"),
			"utf8",
		);
		for (const key of DIRECTION_KEYS) expect(stored).not.toContain(`"${key}"`);
		expect(stored).toContain(`"afterRevision"`);

		const replay = await claimOperation(root, input);
		// the dispatcher still gets the direction from the domain on a replay
		expect(replay.nextDirection.item?.id).toBe(FIXTURE_ITEM_ID);
		expect(cliBody(replay)).toEqual(cliBody(first));
	}, 120_000);
});
