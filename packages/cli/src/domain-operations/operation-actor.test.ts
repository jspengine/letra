/**
 * ITEM-90 AC2, AC4, AC6: the MCP actor is resolved in one place; with
 * runtimeBindings the answer is the one it always was; with several candidate
 * roles the claim keeps `mcp:<client>` and the later operations accept it.
 */
import { fixtureDir } from "../test/workspace-fixture.js";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import {
	claimantRole,
	isMcpActor,
	resolveClaimActor,
	resolveOperationActor,
	type ActorItem,
	type RoleLike,
} from "./operation-actor.js";

const here = dirname(fileURLToPath(import.meta.url));
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const implementer: RoleLike = { id: "implementer", capabilities: ["read_code", "write_code"] };
const coder: RoleLike = { id: "coder", capabilities: ["write_code"] };
const reviewer: RoleLike = { id: "reviewer", capabilities: ["review_code"] };

describe("one place decides which role an MCP actor is (AC2)", () => {
	it("no operation file resolves an mcp: actor on its own", () => {
		const files = readdirSync(here).filter(
			(name) =>
				name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "operation-actor.ts",
		);
		const offenders = files.filter((name) =>
			/startsWith\(["']mcp:["']\)|resolveMcpActor/.test(
				readFileSync(join(here, name), "utf8"),
			),
		);
		expect(offenders).toEqual([]);
	});

	it("every operation that compares an actor with the claim goes through resolveOperationActor", () => {
		const source = readFileSync(join(here, "service.ts"), "utf8");
		expect(source.match(/resolveOperationActor\(/g)?.length).toBe(11);
		expect(source.match(/resolveClaimActor\(/g)?.length).toBe(1);
	});
});

describe("the role an MCP actor takes at claim time", () => {
	it("a non-MCP actor is never rewritten", () => {
		expect(
			resolveClaimActor({
				requestedActor: "implementer",
				workflowRoles: [implementer],
				stageRoles: [implementer],
				capability: "write_code",
			}),
		).toBe("implementer");
		expect(isMcpActor("implementer")).toBe(false);
		expect(isMcpActor("mcp:claude-code")).toBe(true);
	});

	it("takes the single stage role that has the capability", () => {
		expect(
			resolveClaimActor({
				requestedActor: "mcp:claude-code",
				workflowRoles: [implementer, reviewer],
				stageRoles: [implementer],
				capability: "write_code",
			}),
		).toBe("implementer");
	});

	it("an active handoff names the role", () => {
		expect(
			resolveClaimActor({
				requestedActor: "mcp:claude-code",
				handoffTo: "reviewer",
				workflowRoles: [implementer, reviewer],
				stageRoles: [implementer],
				capability: "write_code",
			}),
		).toBe("reviewer");
	});

	it("AC6: with two roles with the capability the actor stays mcp:<client>", () => {
		expect(
			resolveClaimActor({
				requestedActor: "mcp:claude-code",
				workflowRoles: [implementer, coder],
				stageRoles: [implementer, coder],
				capability: "write_code",
			}),
		).toBe("mcp:claude-code");
	});
});

describe("the claim holder (AC3, AC5)", () => {
	const claimed: ActorItem = {
		id: "ITEM-1",
		stage: "code",
		claimedBy: "implementer",
		claimExecutorId: "claude-code",
		claimCapability: "write_code",
	};

	it("is the claim's role when executor, stage role and capability agree", () => {
		expect(claimantRole(claimed, [implementer], "claude-code")).toBe("implementer");
	});

	it("is nobody for another executor, no executor, a role outside the stage or a capability the role lacks", () => {
		expect(claimantRole(claimed, [implementer], "someone-else")).toBeNull();
		expect(claimantRole(claimed, [implementer], undefined)).toBeNull();
		expect(claimantRole(claimed, [reviewer], "claude-code")).toBeNull();
		expect(
			claimantRole(
				{ ...claimed, claimCapability: "review_code" },
				[implementer],
				"claude-code",
			),
		).toBeNull();
		expect(
			claimantRole({ ...claimed, claimedBy: null }, [implementer], "claude-code"),
		).toBeNull();
	});
});

describe("resolveOperationActor over a real workspace", () => {
	it("AC6: an actor that stayed mcp:<client> at claim time is its own holder", () => {
		const root = createBenchFixture();
		roots.push(root);
		const item: ActorItem = {
			id: FIXTURE_ITEM_ID,
			stage: "code",
			claimedBy: "mcp:claude-code",
			claimExecutorId: "claude-code",
			claimCapability: "write_code",
		};
		expect(resolveOperationActor(root, "mcp:claude-code", item, "claude-code")).toBe(
			"mcp:claude-code",
		);
	});

	it("AC4: with runtimeBindings, the binding decides first, as before", () => {
		const root = createBenchFixture();
		roots.push(root);
		writeFileSync(
			join(fixtureDir(root), "agents.json"),
			JSON.stringify({
				version: "1",
				updatedAt: new Date().toISOString(),
				agents: [],
				runtimeBindings: [
					{
						version: "1",
						id: "implementer:implementer:claude-code",
						identityId: "implementer",
						roleId: "implementer",
						executorId: "claude-code",
						capabilities: ["write_code"],
						stageIds: ["code"],
						availability: "online-required",
						harnessVersion: "v0.2.0",
					},
				],
			}),
		);
		// No claim on the item: only the binding can resolve it.
		const unclaimed: ActorItem = { id: FIXTURE_ITEM_ID, stage: "code" };
		expect(resolveOperationActor(root, "mcp:claude-code", unclaimed, undefined)).toBe(
			"implementer",
		);
		expect(
			resolveOperationActor(
				root,
				"mcp:claude-code",
				{ id: FIXTURE_ITEM_ID, stage: "review" },
				undefined,
			),
		).toBe("mcp:claude-code");
	});

	it("without bindings, an unclaimed item leaves the actor as it is", () => {
		const root = createBenchFixture();
		roots.push(root);
		expect(
			resolveOperationActor(
				root,
				"mcp:claude-code",
				{ id: FIXTURE_ITEM_ID, stage: "code" },
				"claude-code",
			),
		).toBe("mcp:claude-code");
	});

	it("AC7: an explicit CLI role is returned untouched", () => {
		const root = createBenchFixture();
		roots.push(root);
		expect(
			resolveOperationActor(
				root,
				"implementer",
				{ id: FIXTURE_ITEM_ID, stage: "code" },
				"claude-code",
			),
		).toBe("implementer");
	});
});
