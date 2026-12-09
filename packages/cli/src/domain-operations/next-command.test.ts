/**
 * ITEM-45, ITEM-91, ITEM-60 (spec nextcommand-correto-em-direcao-e-recusa):
 * every direction and every refusal carries a `nextCommand` the agent runs as
 * it is, and when Letra does not know the right command it suggests none.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveDirection } from "../agent-direction/service.js";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import { directionText, withDirectionScope } from "../commands/direction.js";
import { surfacePayload } from "./compact-result.js";
import {
	claimTarget,
	OPERATION_CAPABILITY,
	requiredCapability,
	STAGE_CAPABILITY,
	STAGE_WORK_OPERATIONS,
} from "./operation-commands.js";
import {
	activateWorkOperation,
	claimOperation,
	completeAcOperation,
	directionForOperation,
	recordExecutionEvent,
	requestHandoffOperation,
	runSecurityReviewOperation,
	submitEvidenceOperation,
	type OperationResult,
} from "./service.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = "2026-11-30T00:00:00.000Z";

/** Direct-layout bench workspace: one implementer item in `code`. */
function benchRoot(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

interface FlowFixtureOptions {
	stage: string;
	/** Executor the stage declares as preferred. */
	preferredExecutor?: string;
}

/** A workspace with design, code, review and security stages, the default roles and one item. */
function flowFixture({ stage, preferredExecutor }: FlowFixtureOptions): string {
	const root = mkdtempSync(join(tmpdir(), "letra-next-command-"));
	useWorkspaceFixture(root);
	roots.push(root);
	const data = fixtureDir(root);
	mkdirSync(join(fixtureDir(data), "identity"), { recursive: true });
	writeFileSync(
		join(fixtureDir(data), "identity", "local.json"),
		JSON.stringify({
			id: "human:owner",
			osUser: "owner",
			hostname: "test-host",
			createdAt: NOW,
		}),
	);
	mkdirSync(join(fixtureDir(data), "specs", "next-command"), { recursive: true });
	writeFileSync(
		join(fixtureDir(data), "specs", "next-command", "spec.md"),
		"# Spec\n\n## Acceptance Criteria\n- [ ] **AC1**: first criterion\n- [ ] **AC2**: second criterion\n",
	);
	const names = ["design", "code", "review", "security"];
	writeFileSync(
		join(fixtureDir(data), "workflow.json"),
		JSON.stringify(
			{
				version: "1.0",
				name: "Next command",
				createdAt: NOW,
				updatedAt: NOW,
				template: "controlled-flow",
				harnessVersion: "v0.2.0",
				stages: names.map((id, order) => ({ id, name: id, order, zone: "doing" })),
				items: [
					{
						id: "ITEM-1",
						description: "Subject",
						stage,
						spec: "next-command",
						createdAt: NOW,
					},
				],
				tools: [],
			},
			null,
			2,
		),
	);
	const harness = join(fixtureDir(data), "harness", "v0.2.0");
	for (const dir of ["flows", "roles", "gates"])
		mkdirSync(join(harness, dir), { recursive: true });
	const roles: Record<string, { stage: string; capabilities: string[] }> = {
		// `read_code` first, like the default harness: it is the trap of ITEM-60 and ITEM-91.
		analyst: { stage: "design", capabilities: ["read_code", "write_spec", "generate_doc"] },
		implementer: { stage: "code", capabilities: ["read_code", "write_code", "run_tests"] },
		reviewer: { stage: "review", capabilities: ["read_code", "review_code", "run_tests"] },
		security: {
			stage: "security",
			capabilities: ["read_code", "security_scan", "dependency_audit"],
		},
	};
	for (const [id, role] of Object.entries(roles))
		writeFileSync(
			join(harness, "roles", `${id}.yaml`),
			`id: ${id}\nlabel: ${id}\ndescription: test\nallowedStages:\n  - ${role.stage}\ncapabilities:\n${role.capabilities.map((c) => `  - ${c}`).join("\n")}\n`,
		);
	const stageYaml = names
		.map((id, order) => {
			const role = Object.entries(roles).find(([, value]) => value.stage === id)?.[0];
			const next = names[order + 1];
			return [
				`  - id: ${id}`,
				`    name: ${id}`,
				`    order: ${order}`,
				"    zone: doing",
				`    agents: ["${role}"]`,
				...(id === stage && preferredExecutor
					? [`    preferredExecutor: ${preferredExecutor}`]
					: []),
				...(next ? ["    transitions:", `      - target: ${next}`] : []),
			].join("\n");
		})
		.join("\n");
	writeFileSync(
		join(harness, "flows", "controlled-flow.yaml"),
		`id: controlled-flow\nversion: 1\nname: Controlled\ndescription: test\ndefaultPolicy: default\noperations:\n  security_review:\n    required_capability: security_scan\n    requires_claim: true\n    allowed_in_stages: [security]\nstages:\n${stageYaml}\n`,
	);
	return root;
}

const revisionOf = (root: string, itemId = "ITEM-1") => resolveDirection(root, { itemId }).revision;
const common = { executorId: "codex", reason: "Seguir o fluxo", evidence: ["npm test"] };

/** One `--flag value` of a suggested command (a quoted value keeps its spaces). */
function flag(command: string | undefined, name: string): string | undefined {
	const match = command?.match(new RegExp(`--${name} (?:"([^"]*)"|(\\S+))`));
	return match ? (match[1] ?? match[2]) : undefined;
}

/** Runs a suggested command the way the CLI would, through the domain operation behind it. */
async function execute(
	root: string,
	command: string,
): Promise<OperationResult | { query: string; revision: string }> {
	const item = command.match(/^letra (?:operation claim|security review) (ITEM-\d+)/)?.[1];
	const shared = {
		itemId: item ?? "",
		actor: flag(command, "actor") ?? "",
		executorId: flag(command, "executor") ?? "",
		expectedRevision: flag(command, "expected-revision") ?? "",
		reason: flag(command, "reason") ?? "",
	};
	if (command.startsWith("letra operation claim "))
		return claimOperation(root, { ...shared, capability: flag(command, "capability") ?? "" });
	if (command.startsWith("letra security review "))
		// The CLI acts as `security` unless --actor says otherwise.
		return runSecurityReviewOperation(root, {
			...shared,
			actor: flag(command, "actor") ?? "security",
		});
	const query = command.match(/^letra direction --(item|run) (\S+) --json$/);
	if (query)
		return {
			query: command,
			revision: resolveDirection(
				root,
				query[1] === "item" ? { itemId: query[2] } : { runId: query[2] },
			).revision,
		};
	throw new Error(`Unsupported suggested command: ${command}`);
}

/** A handoff of the bench item once its criteria are done, so the claim is the first thing it checks. */
function handoff(root: string): Promise<OperationResult> | OperationResult {
	const spec = join(fixtureDir(root), "specs", "bench-primary", "spec.md");
	writeFileSync(spec, readFileSync(spec, "utf8").replaceAll("- [ ]", "- [x]"));
	return requestHandoffOperation(root, {
		itemId: FIXTURE_ITEM_ID,
		actor: "implementer",
		...common,
		to: "reviewer",
		summary: "Pronto",
		expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
	});
}

const isOperation = (value: unknown): value is OperationResult =>
	typeof value === "object" && value !== null && "outcome" in value;

describe("capability table", () => {
	it("maps each stage to the capability of its own work", () => {
		expect(STAGE_CAPABILITY).toEqual({
			design: "write_spec",
			code: "write_code",
			review: "review_code",
			security: "security_scan",
		});
	});

	it("takes the capability of work operations from the stage, never from the role list", () => {
		for (const operation of STAGE_WORK_OPERATIONS) {
			expect(requiredCapability(operation, "code")).toBe("write_code");
			expect(requiredCapability(operation, "design")).toBe("write_spec");
		}
		expect([...STAGE_WORK_OPERATIONS]).toEqual(
			expect.arrayContaining([
				"complete_ac",
				"submit_evidence",
				"request_passage",
				"started",
				"heartbeat",
				"succeeded",
				"failed",
			]),
		);
	});

	it("lets the flow's own declaration win for the operations that name a capability", () => {
		expect(OPERATION_CAPABILITY.security_review?.capability).toBe("security_scan");
		expect(
			requiredCapability("security_review", "anything", {
				operations: {
					security_review: {
						requiredCapability: "custom_scan",
						allowedInStages: [],
						allowedActors: [],
					},
				},
			}),
		).toBe("custom_scan");
		expect(requiredCapability("request_rework", "review")).toBe("review_code");
	});

	it("knows nothing about an operation or stage outside the table", () => {
		expect(requiredCapability("create_item", "code")).toBeUndefined();
		expect(requiredCapability("complete_ac", "nebula")).toBeUndefined();
	});

	it("picks the role that has the capability and never a capability the role lacks", () => {
		const flow = {
			operations: {},
			roles: [
				{
					id: "analyst",
					label: "a",
					description: "",
					allowedStages: ["design"],
					capabilities: ["read_code", "write_spec"],
				},
			],
		};
		const stage = {
			id: "design",
			name: "Design",
			order: 1,
			roleIds: ["analyst"],
			roles: flow.roles,
			agents: ["analyst"],
			gate: null,
			provenance: "harness" as const,
		};
		expect(claimTarget(flow as never, stage as never, "complete_ac", "analyst")).toEqual({
			role: "analyst",
			capability: "write_spec",
		});
		expect(
			claimTarget(flow as never, stage as never, "security_review", "analyst"),
		).toBeUndefined();
		expect(
			claimTarget(
				flow as never,
				{ ...stage, id: "nebula" } as never,
				"complete_ac",
				"analyst",
			),
		).toBeUndefined();
	});
});

describe("AC1 — the refused operation names the capability it needs", () => {
	const refusals: Array<
		[
			string,
			(root: string, expectedRevision: string) => Promise<OperationResult> | OperationResult,
		]
	> = [
		[
			"complete_ac",
			(root, expectedRevision) =>
				completeAcOperation(root, {
					itemId: FIXTURE_ITEM_ID,
					acId: "AC1",
					actor: "implementer",
					...common,
					expectedRevision,
				}),
		],
		[
			"submit_evidence",
			(root, expectedRevision) =>
				submitEvidenceOperation(root, {
					itemId: FIXTURE_ITEM_ID,
					actor: "implementer",
					...common,
					evidence: [{ kind: "command", value: "npm test", source: "local" }],
					expectedRevision,
				}),
		],
		[
			"execution_event",
			(root, expectedRevision) =>
				recordExecutionEvent(root, {
					itemId: FIXTURE_ITEM_ID,
					actor: "implementer",
					...common,
					status: "started",
					expectedRevision,
				}),
		],
		["request_handoff", (root) => handoff(root)],
	];
	it.each(refusals)(
		"CLAIM_REQUIRED of %s suggests a claim with write_code, not read_code",
		async (_name, run) => {
			const root = benchRoot();
			const refusal = await run(root, revisionOf(root, FIXTURE_ITEM_ID));
			expect(refusal).toMatchObject({
				outcome: "rejected",
				reasonCode: "CLAIM_REQUIRED",
				humanRequired: false,
			});
			expect(refusal.nextCommand).toMatch(/^letra operation claim ITEM-1 /);
			expect(flag(refusal.nextCommand, "capability")).toBe("write_code");
			expect(flag(refusal.nextCommand, "actor")).toBe("implementer");
			expect(flag(refusal.nextCommand, "executor")).toBe("codex");
		},
	);
});

describe("AC2 — the stage names the capability of the claim", () => {
	it("the analyst in Design claims with write_spec although read_code comes first in its role", async () => {
		const root = flowFixture({ stage: "design" });
		const refusal = await submitEvidenceOperation(root, {
			itemId: "ITEM-1",
			actor: "analyst",
			...common,
			evidence: [{ kind: "command", value: "npm test", source: "local" }],
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ reasonCode: "CLAIM_REQUIRED" });
		expect(flag(refusal.nextCommand, "actor")).toBe("analyst");
		expect(flag(refusal.nextCommand, "capability")).toBe("write_spec");
	});

	it("the implementer in Code claims with write_code", async () => {
		const root = flowFixture({ stage: "code" });
		const refusal = await submitEvidenceOperation(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			...common,
			evidence: [{ kind: "command", value: "npm test", source: "local" }],
			expectedRevision: revisionOf(root),
		});
		expect(flag(refusal.nextCommand, "capability")).toBe("write_code");
	});

	it("a refused claim with a capability of the wrong vocabulary retries with the stage's work, not capabilities[0]", async () => {
		const root = flowFixture({ stage: "design" });
		const refusal = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "analyst",
			executorId: "codex",
			capability: "design",
			reason: "x",
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ reasonCode: "CAPABILITY_INVALID" });
		expect(flag(refusal.nextCommand, "capability")).toBe("write_spec");
	});
});

describe("AC3 — no guess", () => {
	it("ITEM-73: a stage the old template never had gets its capability from the roles that staff it", async () => {
		const root = flowFixture({ stage: "code" });
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8"));
		workflow.items[0].stage = "nebula";
		workflow.stages.push({ id: "nebula", name: "Nebula", order: 9, zone: "doing" });
		writeFileSync(path, JSON.stringify(workflow));
		const flowPath = join(fixtureDir(root), "harness", "v0.2.0", "flows", "controlled-flow.yaml");
		writeFileSync(
			flowPath,
			`${readFileSync(flowPath, "utf8")}  - id: nebula\n    name: nebula\n    order: 9\n    zone: doing\n    agents: [\"implementer\"]\n`,
		);
		const refusal = await submitEvidenceOperation(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			...common,
			evidence: [{ kind: "command", value: "npm test", source: "local" }],
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: "CLAIM_REQUIRED" });
		// The name "nebula" is nobody's to know: the implementer staffs it, and the implementer's work is write_code.
		expect(refusal.nextCommand).toMatch(/^letra operation claim ITEM-1 --actor implementer --executor [^ ]+ --capability write_code /);
	});

	it("complete_ac without --executor: the executor is not guessed, the refusal only points to the direction", async () => {
		const root = benchRoot();
		const refusal = completeAcOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			acId: "AC1",
			actor: "implementer",
			reason: "x",
			evidence: ["npm test"],
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(refusal).toMatchObject({ reasonCode: "CLAIM_REQUIRED" });
		expect(refusal.nextCommand).toBe(`letra direction --item ${FIXTURE_ITEM_ID} --json`);
	});

	it("no refusal of the operations below suggests a capability the suggested role lacks", async () => {
		const stages: Array<[string, string]> = [
			["design", "analyst"],
			["code", "implementer"],
			["review", "reviewer"],
			["security", "security"],
		];
		for (const [stage, actor] of stages) {
			const root = flowFixture({ stage });
			const refusal = await recordExecutionEvent(root, {
				itemId: "ITEM-1",
				actor,
				...common,
				status: "started",
				expectedRevision: revisionOf(root),
			});
			const role = flag(refusal.nextCommand, "actor");
			const capability = flag(refusal.nextCommand, "capability");
			expect(role).toBe(actor);
			const yaml = readFileSync(
				join(fixtureDir(root), "harness", "v0.2.0", "roles", `${role}.yaml`),
				"utf8",
			);
			expect(yaml).toContain(`- ${capability}`);
			expect(capability).toBe(STAGE_CAPABILITY[stage]);
		}
	});
});

describe("AC4 — a suggested command runs as it is", () => {
	async function followed(root: string, refusal: OperationResult): Promise<void> {
		expect(refusal.nextCommand, JSON.stringify(refusal)).toBeDefined();
		const command = refusal.nextCommand as string;
		expect(command).not.toMatch(/<[^>]+>/);
		const outcome = await execute(root, command);
		if (isOperation(outcome)) {
			expect(outcome.reasonCode).not.toBe("CLAIM_REQUIRED");
			expect(outcome.reasonCode).not.toBe(refusal.reasonCode);
			expect(outcome.outcome).toBe("accepted");
		}
	}

	const evidence = [{ kind: "command" as const, value: "npm test", source: "local" }];

	it("CLAIM_REQUIRED (each operation), ACTOR_NOT_ALLOWED, CAPABILITY_INVALID and DIRECTION_STALE", async () => {
		const cases: Array<[string, (root: string) => Promise<OperationResult> | OperationResult]> =
			[
				[
					"complete_ac",
					(root) =>
						completeAcOperation(root, {
							itemId: FIXTURE_ITEM_ID,
							acId: "AC1",
							actor: "implementer",
							...common,
							expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
						}),
				],
				[
					"submit_evidence",
					(root) =>
						submitEvidenceOperation(root, {
							itemId: FIXTURE_ITEM_ID,
							actor: "implementer",
							...common,
							evidence,
							expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
						}),
				],
				[
					"event",
					(root) =>
						recordExecutionEvent(root, {
							itemId: FIXTURE_ITEM_ID,
							actor: "implementer",
							...common,
							status: "started",
							expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
						}),
				],
				["handoff", (root) => handoff(root)],
				[
					"wrong actor",
					(root) =>
						claimOperation(root, {
							itemId: FIXTURE_ITEM_ID,
							actor: "reviewer",
							executorId: "codex",
							capability: "review_code",
							reason: "x",
							expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
						}),
				],
				[
					"wrong capability",
					(root) =>
						claimOperation(root, {
							itemId: FIXTURE_ITEM_ID,
							actor: "implementer",
							executorId: "codex",
							capability: "design",
							reason: "x",
							expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
						}),
				],
				[
					"stale",
					(root) =>
						claimOperation(root, {
							itemId: FIXTURE_ITEM_ID,
							actor: "implementer",
							executorId: "codex",
							capability: "write_code",
							reason: "x",
							expectedRevision: "sha256:old",
						}),
				],
			];
		for (const [name, run] of cases) {
			const root = benchRoot();
			const refusal = await run(root);
			expect(refusal.outcome, name).toBe("rejected");
			await followed(root, refusal);
		}
	});

	it("CLAIM_EXPIRED: the lapsed lease is renewed by the suggested claim", async () => {
		const root = benchRoot();
		const claim = await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "x",
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(claim.outcome).toBe("accepted");
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8"));
		workflow.items.find((item: { id: string }) => item.id === FIXTURE_ITEM_ID).claimExpiresAt =
			new Date(Date.now() - 60_000).toISOString();
		writeFileSync(path, JSON.stringify(workflow));
		const refusal = await submitEvidenceOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			...common,
			evidence,
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(refusal).toMatchObject({ reasonCode: "CLAIM_EXPIRED" });
		expect(flag(refusal.nextCommand, "capability")).toBe("write_code");
		await followed(root, refusal);
	});

	it("a refusal that only needs a fresh look suggests the query, and it answers", async () => {
		const root = benchRoot();
		const refusal = await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "x",
			expectedRevision: "sha256:old",
		});
		expect(refusal.reasonCode).toBe("DIRECTION_STALE");
		expect(refusal.nextCommand).toBe(`letra direction --item ${FIXTURE_ITEM_ID} --json`);
	});
});

describe("AC5 — special codes carry the real CLI command", () => {
	it("CLAIM_EXPIRED suggests the claim that renews it", async () => {
		const root = flowFixture({ stage: "code" });
		const claim = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "x",
			expectedRevision: revisionOf(root),
		});
		expect(claim.outcome).toBe("accepted");
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8"));
		workflow.items[0].claimExpiresAt = new Date(Date.now() - 60_000).toISOString();
		writeFileSync(path, JSON.stringify(workflow));
		const refusal = await recordExecutionEvent(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			...common,
			status: "heartbeat",
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ reasonCode: "CLAIM_EXPIRED" });
		expect(refusal.nextCommand).toMatch(
			/^letra operation claim ITEM-1 --actor implementer --executor codex --capability write_code --expected-revision sha256:[0-9a-f]+ --reason /,
		);
	});

	it("DIRECTION_STALE suggests the query of the direction the operation compares", async () => {
		const root = flowFixture({ stage: "code" });
		const refusal = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "x",
			expectedRevision: "sha256:old",
		});
		expect(refusal).toMatchObject({
			reasonCode: "DIRECTION_STALE",
			nextCommand: "letra direction --item ITEM-1 --json",
		});
	});

	it("HANDOFF_EXPIRED waits on a human, so it carries no command (AC8 wins)", async () => {
		const root = flowFixture({ stage: "design" });
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8"));
		workflow.items[0].handoff = {
			from: "analyst",
			to: "human",
			summary: "awaiting",
			evidence: [],
			timestamp: new Date(Date.now() - 3_600_000).toISOString(),
			expiresAt: new Date(Date.now() - 1_800_000).toISOString(),
		};
		writeFileSync(path, JSON.stringify(workflow));
		const refusal = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "analyst",
			executorId: "codex",
			capability: "write_spec",
			reason: "x",
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ reasonCode: "HANDOFF_EXPIRED", humanRequired: true });
		expect(refusal.nextCommand).toBeUndefined();
	});

	it("security_review suggests the claim with security_scan, and the real `letra security review` once claimed", async () => {
		const root = flowFixture({ stage: "security" });
		const refusal = await runSecurityReviewOperation(root, {
			itemId: "ITEM-1",
			actor: "security",
			executorId: "scanner",
			reason: "Revisar",
			expectedRevision: revisionOf(root),
		});
		expect(refusal).toMatchObject({ reasonCode: "CAPABILITY_INVALID" });
		expect(flag(refusal.nextCommand, "capability")).toBe("security_scan");
		const claim = await execute(root, refusal.nextCommand as string);
		expect(isOperation(claim) && claim.outcome).toBe("accepted");
		const direction = resolveDirection(root, { itemId: "ITEM-1" });
		expect(direction.nextCommand).toBe(
			`letra security review ITEM-1 --executor scanner --expected-revision ${direction.revision} --reason "Revisao de Security escopada do ITEM-1"`,
		);
		const operation = direction.operations?.find((entry) => entry.id === "security_review");
		expect(operation?.command).toBe(direction.nextCommand);
	});

	it("the security_review operation of the direction has no command while the executor is unknown", () => {
		const root = flowFixture({ stage: "security" });
		const operation = resolveDirection(root, { itemId: "ITEM-1" }).operations?.find(
			(entry) => entry.id === "security_review",
		);
		expect(operation).toBeDefined();
		expect(operation?.command).toBeUndefined();
	});
});

describe("AC6 — the revision is the one the public query returns", () => {
	it("the claim suggested by a refusal carries the revision of the query at that instant, and a Run-scoped direction agrees", async () => {
		const root = benchRoot();
		const refusal = await submitEvidenceOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			...common,
			evidence: [{ kind: "command", value: "npm test", source: "local" }],
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(flag(refusal.nextCommand, "expected-revision")).toBe(
			resolveDirection(root, { itemId: FIXTURE_ITEM_ID }).revision,
		);
		expect(flag(refusal.nextCommand, "expected-revision")).toBe(
			directionForOperation(root, { itemId: FIXTURE_ITEM_ID }).revision,
		);
	});

	it("the principal command of a direction carries that direction's own revision", () => {
		const root = flowFixture({ stage: "design", preferredExecutor: "codex" });
		const direction = resolveDirection(root, { itemId: "ITEM-1" });
		expect(direction.nextCommand).toBeDefined();
		expect(flag(direction.nextCommand, "expected-revision")).toBe(direction.revision);
	});
});

describe("AC7 — direction", () => {
	it("an unclaimed item with a known executor gets the claim of the stage as its principal command", () => {
		const root = flowFixture({ stage: "design", preferredExecutor: "codex" });
		const direction = resolveDirection(root, { itemId: "ITEM-1" });
		expect(direction.nextCommand).toMatch(
			/^letra operation claim ITEM-1 --actor analyst --executor codex --capability write_spec --expected-revision sha256:[0-9a-f]+ --reason /,
		);
		expect(direction.nextCommand).not.toMatch(/<[^>]+>/);
	});

	it("an unclaimed item whose executor is unknown gets no command rather than a placeholder", () => {
		const root = flowFixture({ stage: "design" });
		expect(resolveDirection(root, { itemId: "ITEM-1" }).nextCommand).toBeUndefined();
	});

	// ITEM-46 wrote the text mode before the principal command existed, and it
	// kept showing the first command of the stage, which for an unclaimed item is
	// a `letra ac done` that is refused with CLAIM_REQUIRED.
	it("the text mode shows the principal command of the direction, not the first command of the stage", () => {
		const root = flowFixture({ stage: "code", preferredExecutor: "codex" });
		const direction = withDirectionScope(
			resolveDirection(root, { itemId: "ITEM-1" }),
			"ITEM-1",
		);
		expect(direction.nextCommand).toBeDefined();
		expect(
			direction.commands[0]?.command,
			"the stage's first command is a different, refusable one",
		).not.toBe(direction.nextCommand);
		const line = directionText(root, direction).find((entry) =>
			entry.startsWith("Next command:"),
		);
		expect(line).toBe(`Next command: ${direction.nextCommand}`);
	});

	it("the text mode and the JSON agree on the next command, with or without a principal one", () => {
		for (const preferredExecutor of ["codex", undefined]) {
			const root = flowFixture({ stage: "code", preferredExecutor });
			const direction = withDirectionScope(
				resolveDirection(root, { itemId: "ITEM-1" }),
				"ITEM-1",
			);
			const line = directionText(root, direction).find((entry) =>
				entry.startsWith("Next command:"),
			);
			// Without a principal command the text keeps the first command of the stage, or "none".
			expect(line).toBe(
				`Next command: ${direction.nextCommand ?? direction.commands[0]?.command ?? "none"}`,
			);
		}
	});

	it("a selection keeps its own command, which is the one that resolves the ambiguity", () => {
		const root = flowFixture({ stage: "code", preferredExecutor: "codex" });
		const direction = withDirectionScope(
			resolveDirection(root, { itemId: "ITEM-1" }),
			"ITEM-1",
		);
		const withSelection = {
			...direction,
			assignment: {
				status: "selection-required" as const,
				candidateRunIds: ["run-a", "run-b"],
			},
		};
		const line = directionText(root, withSelection).find((entry) =>
			entry.startsWith("Next command:"),
		);
		expect(line).not.toBe(`Next command: ${direction.nextCommand}`);
	});

	it("the principal command of a direction runs: it is accepted", async () => {
		const root = flowFixture({ stage: "code", preferredExecutor: "codex" });
		const outcome = await execute(
			root,
			resolveDirection(root, { itemId: "ITEM-1" }).nextCommand as string,
		);
		expect(isOperation(outcome) && outcome.outcome).toBe("accepted");
	});

	it("a finished item with no Run offers no command", () => {
		const root = benchRoot();
		const direction = resolveDirection(root, { itemId: "ITEM-3" });
		expect(direction.item?.stage).toBe("done");
		expect(direction.nextCommand).toBeUndefined();
	});

	it("the workspace direction with no item offers no command", () => {
		const root = benchRoot();
		expect(resolveDirection(root, {}).nextCommand).toBeUndefined();
	});

	it("the compact response of an accepted operation carries the next step when there is one", async () => {
		const root = flowFixture({ stage: "security" });
		const accepted = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "security",
			executorId: "scanner",
			capability: "security_scan",
			reason: "x",
			expectedRevision: revisionOf(root),
		});
		const compact = surfacePayload(accepted) as Record<string, unknown>;
		expect(compact.outcome).toBe("accepted");
		expect(compact.nextCommand).toMatch(/^letra security review ITEM-1 /);
	});

	it("the compact response of an accepted operation without an obvious next step has no nextCommand", async () => {
		const root = benchRoot();
		const accepted = await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "codex",
			capability: "write_code",
			reason: "x",
			expectedRevision: revisionOf(root, FIXTURE_ITEM_ID),
		});
		expect(accepted.outcome).toBe("accepted");
		expect((surfacePayload(accepted) as Record<string, unknown>).nextCommand).toBeUndefined();
	});
});

describe("AC8 — a human decision carries no executable command", () => {
	it("a refusal with humanRequired: true has no nextCommand, and the reason stays", async () => {
		const root = flowFixture({ stage: "design" });
		const path = join(fixtureDir(root), "workflow.json");
		const workflow = JSON.parse(readFileSync(path, "utf8"));
		workflow.items[0].handoff = {
			from: "analyst",
			to: "human",
			summary: "awaiting",
			evidence: [],
			timestamp: new Date(Date.now() - 3_600_000).toISOString(),
			expiresAt: new Date(Date.now() - 1_800_000).toISOString(),
		};
		writeFileSync(path, JSON.stringify(workflow));
		const refusal = await claimOperation(root, {
			itemId: "ITEM-1",
			actor: "analyst",
			executorId: "codex",
			capability: "write_spec",
			reason: "x",
			expectedRevision: revisionOf(root),
		});
		expect(refusal.humanRequired).toBe(true);
		expect(refusal.nextCommand).toBeUndefined();
		expect(refusal.reason).toContain("human");
		expect(surfacePayload(refusal)).not.toHaveProperty("nextCommand");
	});

	it("the diagnosis a human-only refusal used to carry stays in the text, not in nextCommand", async () => {
		const root = flowFixture({ stage: "design" });
		const refusal = await activateWorkOperation(root, {
			itemId: "ITEM-404",
			actor: "human:owner",
			reason: "x",
			expectedRevision: directionForOperation(root, { itemId: "ITEM-404" }).revision,
		});
		expect(refusal).toMatchObject({
			outcome: "rejected",
			reasonCode: "ITEM_NOT_FOUND",
			humanRequired: true,
		});
		expect(refusal.nextCommand).toBeUndefined();
		expect(refusal.recoveryActions).toContain("Comando para o humano: letra flow backlog list");
	});
});
