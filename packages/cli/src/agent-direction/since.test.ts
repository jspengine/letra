/**
 * ITEM-47 (spec direcao-so-o-que-mudou): `letra direction --since <revision>`
 * and `get_direction` with `since` answer "unchanged" when the revision the
 * agent holds is the current one, and the direction, marked changed, otherwise.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import directionCommand from "../commands/direction.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { getLetraDir } from "../workspace/resolver.js";
import { resolveFallbackDirection } from "./fallback.js";
import { answerSince, INVALID_SINCE, isRevision, REVISION_PATTERN } from "./since.js";

const roots: string[] = [];
const originalCwd = process.cwd();
afterEach(() => {
	process.chdir(originalCwd);
	process.exitCode = undefined;
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

// biome-ignore lint/suspicious/noExplicitAny: the test reads both shapes as JSON
type Json = Record<string, any>;
type ToolText = { content: Array<{ text?: string }> };

const STALE = `sha256:${"0".repeat(64)}`;

async function withMcp<T>(
	root: string,
	use: (call: (tool: string, args?: Record<string, unknown>) => Promise<{ text: string; json: Json }>, client: Client) => Promise<T>,
): Promise<T> {
	const server = createLetraMcpServer(root, { profile: "agent" });
	const client = new Client({ name: "claude-code", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	const call = async (tool: string, args: Record<string, unknown> = {}) => {
		const text = ((await client.callTool({ name: tool, arguments: args })) as ToolText).content[0]?.text ?? "{}";
		return { text, json: JSON.parse(text) as Json };
	};
	try {
		return await use(call, client);
	} finally {
		await client.close();
		await server.close();
	}
}

/** Runs the real `letra direction` command in `root`; returns what it printed on stdout and stderr. */
async function runCli(root: string, args: string[]): Promise<{ out: string; err: string; exitCode: number | undefined }> {
	process.chdir(root);
	process.exitCode = undefined;
	let out = "";
	let err = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		out += String(chunk);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		err += String(chunk);
		return true;
	});
	vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
		out += `${parts.join(" ")}\n`;
	});
	await directionCommand().parseAsync(["node", "direction", ...args]);
	const exitCode = process.exitCode as number | undefined;
	vi.restoreAllMocks();
	return { out, err, exitCode };
}

const currentRevision = (root: string, itemId?: string) => resolveFallbackDirection(root, itemId ? { itemId } : {}).revision;

describe("the helper", () => {
	it("recognizes only sha256 plus 64 lowercase hex digits", () => {
		expect(isRevision(STALE)).toBe(true);
		for (const bad of ["", "abc", "sha256:abc", `sha256:${"G".repeat(64)}`, `sha256:${"A".repeat(64)}`, `${"0".repeat(64)}`, `sha256:${"0".repeat(65)}`, 42, null, undefined]) {
			expect(isRevision(bad), String(bad)).toBe(false);
		}
		expect(REVISION_PATTERN.test(STALE)).toBe(true);
	});

	it("answers unchanged for the same revision and the direction, marked, for any other", () => {
		const direction = { revision: STALE, scope: "item" };
		expect(answerSince(direction, { revision: STALE, x: 1 }, STALE)).toEqual({ unchanged: true, revision: STALE, scope: "item" });
		const other = `sha256:${"1".repeat(64)}`;
		expect(answerSince(direction, { revision: STALE, x: 1 }, other)).toEqual({ revision: STALE, x: 1, since: other, changed: true });
	});
});

describe("AC1: nothing changed", () => {
	it("the CLI answers unchanged with the revision in under 200 characters", async () => {
		const root = fixture();
		const revision = currentRevision(root, FIXTURE_ITEM_ID);
		const { out, exitCode } = await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", revision]);
		expect(exitCode).toBeUndefined();
		expect(out.trim().length).toBeLessThan(200);
		expect(JSON.parse(out)).toEqual({ unchanged: true, revision, scope: "item" });
	});

	it("get_direction does the same over MCP", async () => {
		const root = fixture();
		const revision = currentRevision(root, FIXTURE_ITEM_ID);
		await withMcp(root, async (call) => {
			const { text, json } = await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: revision });
			expect(text.length).toBeLessThan(200);
			expect(json).toEqual({ unchanged: true, revision, scope: "item" });
		});
	});

	it("answers the same on the CLI and on MCP, for the workspace scope too", async () => {
		const root = fixture();
		const revision = currentRevision(root);
		const cli = JSON.parse((await runCli(root, ["--since", revision])).out);
		const mcp = await withMcp(root, async (call) => (await call("get_direction", { since: revision })).json);
		expect(cli).toEqual({ unchanged: true, revision, scope: "workspace" });
		expect(mcp).toEqual(cli);
	});
});

describe("AC2: something changed", () => {
	it("an old revision gets the lean direction, marked changed and carrying since", async () => {
		const root = fixture();
		const revision = currentRevision(root, FIXTURE_ITEM_ID);
		const cli = JSON.parse((await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", STALE])).out);
		expect(cli).toMatchObject({ changed: true, since: STALE, revision });
		expect(cli.static).toBeDefined();
		expect(cli.operations).toBeUndefined();
		const full = JSON.parse((await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", STALE, "--full"])).out);
		expect(full).toMatchObject({ changed: true, since: STALE, revision });
		expect(full.operations).toBeDefined();
		await withMcp(root, async (call) => {
			const { json } = await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: STALE });
			expect(json).toMatchObject({ changed: true, since: STALE, revision });
			expect(json.static).toBeDefined();
		});
	});
});

describe("AC3: scope", () => {
	it("the revision of the workspace never matches an item query, and the other way around", async () => {
		const root = fixture();
		const workspaceRevision = currentRevision(root);
		const itemRevision = currentRevision(root, FIXTURE_ITEM_ID);
		expect(workspaceRevision).not.toBe(itemRevision);
		const asItem = JSON.parse((await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", workspaceRevision])).out);
		expect(asItem.unchanged).toBeUndefined();
		expect(asItem).toMatchObject({ changed: true, revision: itemRevision });
		const asWorkspace = JSON.parse((await runCli(root, ["--since", itemRevision])).out);
		expect(asWorkspace.unchanged).toBeUndefined();
		expect(asWorkspace).toMatchObject({ changed: true, revision: workspaceRevision });
		await withMcp(root, async (call) => {
			const { json } = await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: workspaceRevision });
			expect(json.unchanged).toBeUndefined();
			expect(json.changed).toBe(true);
		});
	});
});

describe("AC4: an invalid revision is refused", () => {
	it.each(["abc", "sha256:abc", `sha256:${"G".repeat(64)}`, `sha256:${"A".repeat(64)}`, ""])("the CLI refuses %j and prints no direction", async (bad) => {
		const root = fixture();
		const { out, err, exitCode } = await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", bad]);
		expect(exitCode).toBe(1);
		expect(out).toBe("");
		expect(err).toContain(INVALID_SINCE);
		expect(err).toContain("sha256:<64");
		expect(err).not.toContain("changed");
	});

	it("get_direction refuses it with a reason code and no direction", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			for (const bad of ["abc", "sha256:abc", `sha256:${"Z".repeat(64)}`]) {
				const { json } = await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: bad });
				expect(json.reasonCode).toBe(INVALID_SINCE);
				expect(json.message).toContain("sha256:<64");
				expect(json.changed).toBeUndefined();
				expect(json.revision).toBeUndefined();
			}
		});
	});
});

describe("AC5: consistency with the operations", () => {
	it("the afterRevision an operation returns is unchanged, and the one before it is changed", async () => {
		const root = fixture();
		await withMcp(root, async (call) => {
			const before = (await call("get_direction", { itemId: FIXTURE_ITEM_ID })).json.revision;
			const operation = (
				await call("claim", {
					itemId: FIXTURE_ITEM_ID,
					executorId: "since-test",
					capability: "write_code",
					expectedRevision: before,
					reason: "since consistency test",
				})
			).json;
			expect(operation.outcome).toBe("accepted");
			const after = operation.afterRevision as string;
			expect(after).not.toBe(before);
			expect((await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: after })).json).toMatchObject({ unchanged: true, revision: after });
			expect((await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: before })).json).toMatchObject({ changed: true, since: before });
		});
		const cliAnswer = JSON.parse((await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", STALE])).out);
		expect(cliAnswer.changed).toBe(true);
	});
});

describe("AC6: reading with since writes nothing", () => {
	it("leaves workflow.json and the runs untouched, on the CLI and on MCP", async () => {
		const root = fixture();
		const files = ["workflow.json"].map((name) => join(getLetraDir(root), name));
		const snapshot = () => files.map((file) => readFileSync(file, "utf8"));
		const before = snapshot();
		const revision = currentRevision(root, FIXTURE_ITEM_ID);
		await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", revision]);
		await runCli(root, ["--item", FIXTURE_ITEM_ID, "--since", STALE]);
		await withMcp(root, async (call) => {
			await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: revision });
			await call("get_direction", { itemId: FIXTURE_ITEM_ID, since: STALE });
		});
		expect(snapshot()).toEqual(before);
	});
});

describe("AC7: the schema stays small", () => {
	it("since adds a few tokens to tools/list, far below 60", async () => {
		const root = fixture();
		await withMcp(root, async (_call, client) => {
			const { tools } = await client.listTools();
			const getDirection = tools.find((tool) => tool.name === "get_direction");
			const since = (getDirection?.inputSchema.properties as Record<string, unknown> | undefined)?.since;
			expect(since).toBeDefined();
			expect(Math.ceil(JSON.stringify({ since }).length / 4)).toBeLessThan(60);
		});
	});
});
