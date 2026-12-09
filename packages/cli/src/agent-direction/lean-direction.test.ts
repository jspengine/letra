/**
 * ITEM-46 / ITEM-89 (spec direcao-enxuta-por-padrao): `letra direction` and
 * `get_direction` return the lean form by default. The lean form is a
 * projection of the full direction: same revision, static parts by reference.
 */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDirectionSnapshot } from "@letra/types";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import directionCommand, { directionText, withDirectionScope } from "../commands/direction.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { resolveFallbackDirection } from "./fallback.js";
import { resolveDirection } from "./service.js";
import { leanDirection as projectLean } from "./lean.js";
import { updateItemOperation } from "../domain-operations/service.js";

/** The lean form as the tests read it: loose JSON, as a client sees it. */
// biome-ignore lint/suspicious/noExplicitAny: the test reads the projection as JSON
const leanDirection = (direction: unknown, root: string): Record<string, any> =>
	projectLean(direction as AgentDirectionSnapshot, root);

const roots: string[] = [];
const originalCwd = process.cwd();
afterEach(() => {
	process.chdir(originalCwd);
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

type ToolText = { content: Array<{ text?: string }> };
// biome-ignore lint/suspicious/noExplicitAny: the test reads both shapes
type Json = Record<string, any>;

async function withMcp<T>(
	root: string,
	use: (
		call: (tool: string, args?: Record<string, unknown>) => Promise<Json>,
		client: Client,
	) => Promise<T>,
): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call = async (tool: string, args: Record<string, unknown> = {}): Promise<Json> =>
		JSON.parse(
			((await client.callTool({ name: tool, arguments: args })) as ToolText).content[0]
				?.text ?? "{}",
		);
	try {
		return await use(call, client);
	} finally {
		await client.close();
		await server.close();
	}
}

/** Runs the real `letra direction` command in `root` and returns what it printed. */
async function runCli(root: string, args: string[]): Promise<string> {
	process.chdir(root);
	let out = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		out += String(chunk);
		return true;
	});
	vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
		out += `${parts.join(" ")}\n`;
	});
	await directionCommand().parseAsync(["node", "direction", ...args]);
	vi.restoreAllMocks();
	return out;
}
const cliJson = async (root: string, args: string[]): Promise<Json> =>
	JSON.parse(await runCli(root, ["--json", ...args]));

async function claim(
	call: (tool: string, args?: Record<string, unknown>) => Promise<Json>,
	itemId: string,
	executorId: string,
): Promise<Json> {
	const head = await call("get_direction", { itemId });
	return call("claim", {
		itemId,
		executorId,
		capability: "write_code",
		expectedRevision: head.revision,
		reason: "lean test",
	});
}

describe("AC1: the lean and the full direction have the same revision", () => {
	it("workspace and item scope, on the CLI and on MCP", async () => {
		const root = fixture();
		for (const args of [[], ["--item", FIXTURE_ITEM_ID]]) {
			const lean = await cliJson(root, args);
			const full = await cliJson(root, [...args, "--full"]);
			expect(lean.revision).toBe(full.revision);
			expect(lean.operations).toBeUndefined();
		}
		await withMcp(root, async (call) => {
			const lean = await call("get_direction");
			expect(lean.revision).toBe(resolveDirection(root).revision);
			const leanItem = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			expect(leanItem.revision).toBe(
				resolveDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
			);
			expect(leanItem.operations).toBeUndefined();
		});
	}, 60_000);

	it("Run scope, and it is the revision an operation compares", async () => {
		const root = fixture();
		await withMcp(root, async (call, client) => {
			const claimed = await claim(call, FIXTURE_ITEM_ID, "claude-code");
			expect(claimed.outcome).toBe("accepted");
			const lean = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			expect(lean.run?.id).toBeTruthy();
			const full = resolveFallbackDirection(root, { runId: lean.run.id });
			expect(lean.revision).toBe(full.revision);
			expect((await cliJson(root, ["--run", lean.run.id])).revision).toBe(full.revision);
			expect((await cliJson(root, ["--run", lean.run.id, "--full"])).revision).toBe(
				full.revision,
			);
			// an operation that compares this revision is accepted
			const done = await call("complete_ac", {
				itemId: FIXTURE_ITEM_ID,
				acId: "AC1",
				executorId: "claude-code",
				evidence: ["ok"],
				expectedRevision: lean.revision,
				reason: "same revision",
			});
			expect(done.outcome).toBe("accepted");
			const resource = await client.readResource({ uri: "letra://direction" });
			const body = JSON.parse(String((resource.contents[0] as { text?: string }).text));
			expect(body.operations).toBeUndefined();
			expect(body.static?.operations?.sha256).toMatch(/^[a-f0-9]{64}$/);
		});
	}, 120_000);
});

describe("AC4: nothing an agent uses is lost", () => {
	it("the lean item direction carries what the agent acts on", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			await claim(call, FIXTURE_ITEM_ID, "claude-code");
			const lean = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			const full = resolveDirection(root, { itemId: FIXTURE_ITEM_ID });
			for (const key of [
				"item",
				"roleIds",
				"pendingAC",
				"warnings",
				"run",
				"revision",
				"mode",
				"allowedStageIds",
			]) {
				expect(lean, key).toHaveProperty(key);
			}
			expect(lean.assignment.status).toBe("assigned");
			expect(lean.item.id).toBe(FIXTURE_ITEM_ID);
			expect(lean.item.stage).toBe(full.item?.stage);
			expect(lean.item.claimedBy).toBe(full.item?.claimedBy);
			expect(lean.roleIds).toEqual(full.roleIds);
			expect(lean.pendingAC).toEqual(full.pendingAC);
			expect(lean.warnings).toEqual(full.warnings);
			// the fixture's flow has no commands or actions: the lean form leaves empty lists out
			expect(lean).not.toHaveProperty("commands");
			expect(lean).not.toHaveProperty("nextActions");
			// with content they are carried whole
			const rich = leanDirection(
				{
					...full,
					commands: [
						{
							id: "c",
							command: "letra flow ac ITEM-1 1",
							label: "Mark",
							mutates: true,
						},
					],
					nextActions: [{ id: "a", label: "Do", reason: "why" }],
					prohibitions: ["no"],
					requiredEvidence: ["tests"],
					objective: "Ship it",
				},
				root,
			);
			expect(rich.commands).toHaveLength(1);
			expect(rich.nextActions).toHaveLength(1);
			expect(rich.prohibitions).toEqual(["no"]);
			expect(rich.requiredEvidence).toEqual(["tests"]);
			expect(rich.objective).toBe("Ship it");
			for (const gone of ["operations", "gates", "references", "governanceReferences"])
				expect(lean, gone).not.toHaveProperty(gone);
		});
	}, 60_000);

	it("an agent finishes an item over MCP reading only the lean direction", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			const head = () => call("get_direction", { itemId: FIXTURE_ITEM_ID });
			const base = {
				itemId: FIXTURE_ITEM_ID,
				executorId: "claude-code",
				reason: "lean flow",
			};
			expect(
				(
					await call("claim", {
						...base,
						capability: "write_code",
						expectedRevision: (await head()).revision,
					})
				).outcome,
			).toBe("accepted");
			// AC by AC, each one the pendingAC the lean direction names
			for (let guard = 0; guard < 5; guard++) {
				const lean = await head();
				if (!lean.pendingAC) break;
				const done = await call("complete_ac", {
					...base,
					acId: lean.pendingAC.id,
					evidence: ["ok"],
					expectedRevision: lean.revision,
				});
				expect(done.outcome, lean.pendingAC.id).toBe("accepted");
			}
			const lean = await head();
			expect(lean.pendingAC).toBeNull();
			const passage = await call("request_passage", {
				...base,
				targetStageId: "review",
				to: "reviewer",
				summary: "done",
				evidence: ["ok"],
				expectedRevision: lean.revision,
			});
			expect(passage.outcome).toBe("accepted");
		});
	}, 120_000);
});

describe("AC5: the static parts go by reference with a hash", () => {
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");

	it("load_reference returns content whose sha256 is the one in the direction", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			const lean = await call("get_direction", { itemId: FIXTURE_ITEM_ID });
			expect(lean.static.operations.ref).toBeTruthy();
			expect(lean.static.gates.ref).toBeTruthy();
			for (const key of ["operations", "gates"] as const) {
				const loaded = await call("load_reference", {
					id: lean.static[key].ref,
					itemId: FIXTURE_ITEM_ID,
				});
				expect(loaded.status).toBe("current");
				expect(sha(loaded.content)).toBe(lean.static[key].sha256);
				expect(loaded.sha256).toBe(lean.static[key].sha256);
				expect(Array.isArray(JSON.parse(loaded.content))).toBe(true);
				const stale = await call("load_reference", {
					id: lean.static[key].ref,
					itemId: FIXTURE_ITEM_ID,
					expectedSha256: "0".repeat(64),
				});
				expect(stale.reasonCode).toBe("REFERENCE_STALE");
			}
			// the content is the full direction's operations/gates, minus the item-specific command
			const full = resolveDirection(root, { itemId: FIXTURE_ITEM_ID });
			const ops = JSON.parse(
				(
					await call("load_reference", {
						id: lean.static.operations.ref,
						itemId: FIXTURE_ITEM_ID,
					})
				).content,
			);
			expect(ops.map((o: { id: string }) => o.id)).toEqual(
				(full.operations ?? []).map((o) => o.id),
			);
		});
	}, 60_000);

	it("does not change when only the item changes", async () => {
		const root = fixture();
		const before = leanDirection(resolveDirection(root, { itemId: FIXTURE_ITEM_ID }), root);
		const other = leanDirection(
			resolveDirection(root, { itemId: FIXTURE_REFUSAL_ITEM_ID }),
			root,
		);
		const updated = await updateItemOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			description: "edited only",
			actor: "implementer",
			expectedRevision: before.revision,
			reason: "item only",
		});
		expect(updated.outcome).toBe("accepted");
		const after = leanDirection(resolveDirection(root, { itemId: FIXTURE_ITEM_ID }), root);
		expect(after.revision).not.toBe(before.revision);
		expect(after.static.operations.sha256).toBe(before.static.operations.sha256);
		expect(after.static.gates.sha256).toBe(before.static.gates.sha256);
		expect(other.static.operations.sha256).toBe(before.static.operations.sha256);
	}, 60_000);

	it("changes when the published flow changes", () => {
		const root = fixture();
		// the fixture's flow declares no operations or gates: give the direction some
		const operation = {
			id: "security_review",
			description: "Scan",
			requiredCapability: "security_scan",
			requiresClaim: true,
			allowedInStages: ["code"],
			allowedActors: [],
		};
		const gate = {
			id: "spec-approved",
			name: "Spec approved",
			type: "human",
			blocking: true,
		} as never;
		const full = {
			...resolveDirection(root, { itemId: FIXTURE_ITEM_ID }),
			operations: [operation],
			gates: [gate],
		};
		const changedOperation = structuredClone(full);
		changedOperation.operations = [{ ...operation, allowedInStages: ["code", "extra-stage"] }];
		const changedGate = structuredClone(full);
		changedGate.gates = [
			gate,
			{ id: "new-gate", name: "New", type: "human", blocking: true } as never,
		];
		// a command built for the item/revision is not flow content
		const withCommand = structuredClone(full) as Record<string, unknown>;
		withCommand.operations = [
			{
				...operation,
				command: "letra security review ITEM-1 --expected-revision sha256:abc",
			},
		];
		const base = leanDirection(full, root).static;
		expect(leanDirection(changedOperation, root).static.operations.sha256).not.toBe(
			base.operations.sha256,
		);
		expect(leanDirection(changedOperation, root).static.gates.sha256).toBe(base.gates.sha256);
		expect(leanDirection(changedGate, root).static.gates.sha256).not.toBe(base.gates.sha256);
		expect(leanDirection(changedGate, root).static.operations.sha256).toBe(
			base.operations.sha256,
		);
		expect(leanDirection(withCommand, root).static.operations.sha256).toBe(
			base.operations.sha256,
		);
	});
});

describe("AC6: candidates only when selection is required", () => {
	const candidates = (count: number) =>
		Array.from({ length: count }, (_, index) => `run-${String(index).padStart(3, "0")}`);
	const withAssignment = (root: string, assignment: AgentDirectionSnapshot["assignment"]) =>
		({ ...resolveDirection(root), assignment }) as AgentDirectionSnapshot;

	it("selection-required: at most 5 ids, the total and a command with --item", () => {
		const root = fixture();
		const lean = leanDirection(
			withAssignment(root, { status: "selection-required", candidateRunIds: candidates(27) }),
			root,
		);
		expect(lean.assignment.status).toBe("selection-required");
		expect(lean.assignment.candidateRunIds).toHaveLength(5);
		expect(lean.assignment.candidateCount).toBe(27);
		expect(lean.assignment.nextCommand).toContain("--item");
		expect(lean.assignment.nextCommand).toContain("letra direction");
	});

	it("selection-required with few candidates keeps them all", () => {
		const root = fixture();
		const lean = leanDirection(
			withAssignment(root, { status: "selection-required", candidateRunIds: candidates(2) }),
			root,
		);
		expect(lean.assignment.candidateRunIds).toHaveLength(2);
		expect(lean.assignment.candidateCount).toBe(2);
	});

	it("assigned and unassigned carry no candidate field", () => {
		const root = fixture();
		const assigned = leanDirection(
			withAssignment(root, { status: "assigned", runId: "run-001" }),
			root,
		);
		const unassigned = leanDirection(withAssignment(root, { status: "unassigned" }), root);
		for (const lean of [assigned, unassigned]) {
			for (const field of ["candidateRunIds", "candidateCount", "nextCommand"])
				expect(lean.assignment, field).not.toHaveProperty(field);
		}
		expect(assigned.assignment.runId).toBe("run-001");
	});

	it("two real Runs on MCP: capped, counted, and the command resolves", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			expect((await claim(call, FIXTURE_ITEM_ID, "agent-a")).outcome).toBe("accepted");
			const second = await claim(call, FIXTURE_REFUSAL_ITEM_ID, "agent-b");
			expect(second.outcome, JSON.stringify(second)).toBe("accepted");
			const lean = await call("get_direction");
			expect(lean.assignment.status).toBe("selection-required");
			expect(lean.assignment.candidateCount).toBe(2);
			expect(lean.assignment.nextCommand).toMatch(/--item ITEM-\d+/);
		});
	}, 120_000);
});

describe("AC7: the text mode", () => {
	it("shows stage, role, pending AC, revision and nextCommand in at most 10 lines", async () => {
		const root = fixture();
		const text = (await runCli(root, ["--item", FIXTURE_ITEM_ID])).trimEnd();
		const lines = text.split("\n");
		expect(lines.length).toBeLessThanOrEqual(10);
		const full = resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID });
		expect(text).toContain(full.item?.stage as string);
		expect(text).toContain(full.roleIds[0] as string);
		expect(text).toContain(full.pendingAC?.id as string);
		expect(text).toContain(full.revision);
		// the fixture's flow declares no commands, so the line says so; a flow with commands shows the first
		expect(text).toMatch(/Next command: (none|letra )/);
		expect(text).not.toContain("{");
	}, 60_000);

	it("names the first command of the flow as nextCommand, and stays within 10 lines with many warnings", () => {
		const root = fixture();
		const direction = {
			...withDirectionScope(
				resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID }),
				FIXTURE_ITEM_ID,
			),
			commands: [
				{
					id: "mark-ac",
					command: "letra flow ac ITEM-1 1",
					label: "Mark AC",
					mutates: true,
				},
			],
			warnings: Array.from({ length: 12 }, (_, index) => ({
				code: `W${index}`,
				message: "x",
			})),
		};
		const lines = directionText(root, direction);
		expect(lines.length).toBeLessThanOrEqual(10);
		expect(lines.join("\n")).toContain("Next command: letra flow ac ITEM-1 1");
		expect(lines.join("\n")).toContain("(+8)");
	});

	it("the workspace scope still says how to pick an item, within 10 lines", async () => {
		const root = fixture();
		const lines = (await runCli(root, [])).trimEnd().split("\n");
		expect(lines.length).toBeLessThanOrEqual(10);
		expect(lines.join("\n")).toContain("--item");
	}, 60_000);
});

describe("AC8: --full is the direction of before, field by field", () => {
	it("equals the fallback direction with its scope, for workspace, item and Run", async () => {
		const root = fixture();
		const expectSame = async (args: string[], target: { itemId?: string; runId?: string }) => {
			const fullRaw = await cliJson(root, [...args, "--full"]);
			// ITEM-137: the CLI stamps the workspace it used on every answer; the fallback direction has no such field.
			expect(fullRaw.workspace).toMatchObject({ resolution: expect.stringMatching(/^(explicit|suggested|selected)$/) });
			const { generatedAt: _fullAt, workspace: _workspace, ...full } = fullRaw;
			const { generatedAt: _expectedAt, ...expected } = JSON.parse(
				JSON.stringify({ ...resolveFallbackDirection(root, target), scope: full.scope }),
			);
			const { warnings: fullWarnings, ...rest } = full;
			const { warnings: expectedWarnings, ...expectedRest } = expected;
			expect(rest).toEqual(expectedRest);
			expect(
				fullWarnings
					.map((w: { code: string }) => w.code)
					.filter((c: string) => c !== "DIRECTION_SCOPE_WORKSPACE"),
			).toEqual(expectedWarnings.map((w: { code: string }) => w.code));
			for (const field of [
				"operations",
				"gates",
				"references",
				"governanceReferences",
				"source",
			])
				expect(full, field).toHaveProperty(field);
			expect(full).not.toHaveProperty("static");
		};
		await expectSame([], {});
		await expectSame(["--item", FIXTURE_ITEM_ID], { itemId: FIXTURE_ITEM_ID });
		await withMcp(root, async (call) => {
			await claim(call, FIXTURE_ITEM_ID, "claude-code");
			const run = (await call("get_direction", { itemId: FIXTURE_ITEM_ID })).run.id as string;
			await expectSame(["--run", run], { runId: run });
		});
	}, 120_000);
});
