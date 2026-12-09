/**
 * ITEM-48: `letra resume` gives an agent what it needs to resume work, in at
 * most ~1,500 characters. One group per acceptance criterion of the spec
 * `letra-resume`.
 */
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "../bench/fixture.js";
import { buildHarnessSnapshot } from "../adapters/builder.js";
import { formatAdapterContent } from "../adapters/formatters.js";
import logCommand from "../commands/log.js";
import resumeCommand from "../commands/resume.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { claimOperation } from "../domain-operations/service.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { jsonlPathForDate, logEntry, queryLog } from "../session-log.js";
import { resolveFallbackDirection } from "./fallback.js";
import { buildResume, renderResume, RESUME_MAX_CHARS } from "./resume.js";
import { fixtureDir } from "../test/workspace-fixture.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): string {
	const root = createBenchFixture();
	roots.push(root);
	return root;
}

async function claim(root: string, itemId: string, executorId = "bench"): Promise<void> {
	const result = await claimOperation(root, {
		itemId,
		actor: "implementer",
		executorId,
		capability: "write_code",
		ttlMinutes: 60,
		expectedRevision: resolveFallbackDirection(root, { itemId }).revision,
		reason: "resume test: claim",
	});
	expect(result.outcome).toBe("accepted");
}

type RawWorkflow = { items: Array<Record<string, unknown>> };
function editWorkflow(root: string, edit: (workflow: RawWorkflow) => void): void {
	const path = join(fixtureDir(root), "workflow.json");
	const workflow = JSON.parse(readFileSync(path, "utf8")) as RawWorkflow;
	edit(workflow);
	writeFileSync(path, JSON.stringify(workflow, null, 2));
}

function setHandoff(root: string, itemId: string, handoff: Record<string, unknown>): void {
	editWorkflow(root, (workflow) => {
		const item = workflow.items.find((candidate) => candidate.id === itemId);
		if (!item) throw new Error(`no ${itemId}`);
		item.handoff = handoff;
	});
}

const handoff = (overrides: Record<string, unknown> = {}) => ({
	status: "accepted",
	from: "reviewer",
	to: "implementer",
	summary: "Review found two gaps; fix the parser before the next handoff.",
	evidence: [],
	timestamp: "2026-11-30T10:00:00.000Z",
	expiresAt: "2099-01-01T00:00:00.000Z",
	...overrides,
});

describe("AC1 - resume with one item in progress", () => {
	it("shows workspace, item, stage, role, claim, pending AC, last handoff with its summary and the nextCommand, in <= 1,500 chars", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		setHandoff(root, FIXTURE_ITEM_ID, handoff());

		const resume = buildResume(root);
		const text = renderResume(resume);

		expect(text.length).toBeLessThanOrEqual(RESUME_MAX_CHARS);
		expect(text).toContain(fixtureDir(root).replace(/\\/g, "/"));
		expect(text).toContain(FIXTURE_ITEM_ID);
		expect(text).toContain("code");
		expect(text).toContain("implementer");
		expect(text).toContain("bench");
		expect(text).toContain("AC1");
		expect(text).toContain("reviewer");
		expect(text).toContain("Review found two gaps");
		const item = resume.inProgress[0]!;
		expect(item.nextCommand).toMatch(/^letra /);
		expect(text).toContain(item.nextCommand!);
	});

	it("truncates a long handoff summary to 300 chars and still fits the budget", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		setHandoff(root, FIXTURE_ITEM_ID, handoff({ summary: "x".repeat(2000) }));
		const resume = buildResume(root);
		expect(resume.inProgress[0]!.handoff!.summary.length).toBeLessThanOrEqual(300);
		expect(renderResume(resume).length).toBeLessThanOrEqual(RESUME_MAX_CHARS);
	});

	it("marks a handoff whose reservation lapsed as expired", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		setHandoff(
			root,
			FIXTURE_ITEM_ID,
			handoff({ status: "pending", expiresAt: "2020-01-01T00:00:00.000Z" }),
		);
		const resume = buildResume(root);
		expect(resume.inProgress[0]!.handoff!.expired).toBe(true);
		expect(renderResume(resume)).toContain("vencido");
	});
});

describe("AC2 - what depends on a human", () => {
	it("lists a handoff to the human in its own section and gives that item no executable nextCommand", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		setHandoff(
			root,
			FIXTURE_ITEM_ID,
			handoff({
				status: "pending",
				from: "implementer",
				to: "human",
				summary: "Ready for approval.",
			}),
		);
		const resume = buildResume(root);
		const item = resume.inProgress.find((entry) => entry.id === FIXTURE_ITEM_ID)!;
		expect(item.waitingOnHuman).toBe(true);
		expect(item.nextCommand).toBeNull();
		expect(resume.human.map((entry) => entry.itemId)).toContain(FIXTURE_ITEM_ID);

		const text = renderResume(resume);
		expect(text).toContain("Depende de humano");
		const section = text.slice(text.indexOf("Depende de humano"));
		expect(section).toContain(FIXTURE_ITEM_ID);
		expect(text).not.toMatch(/Próximo: letra/);
	});

	it("lists a pending human handoff even when the item has no claim", () => {
		const root = fixture();
		setHandoff(
			root,
			FIXTURE_REFUSAL_ITEM_ID,
			handoff({ status: "pending", to: "human", summary: "Needs a decision." }),
		);
		const resume = buildResume(root);
		expect(resume.inProgress).toHaveLength(0);
		expect(resume.human.map((entry) => entry.itemId)).toEqual([FIXTURE_REFUSAL_ITEM_ID]);
	});
});

describe("AC3 - nothing in progress", () => {
	it("says so and points to the next backlog item, without error", () => {
		const root = fixture();
		const resume = buildResume(root);
		expect(resume.inProgress).toEqual([]);
		expect(resume.next?.itemId).toBe(FIXTURE_ITEM_ID);
		const text = renderResume(resume);
		expect(text).toContain("Nada em andamento");
		expect(text).toContain(FIXTURE_ITEM_ID);
	});
});

describe("AC4 - several items in progress", () => {
	it("lists all of them, most recent first, and picks none", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID, "first");
		await new Promise((done) => setTimeout(done, 20));
		await claim(root, FIXTURE_REFUSAL_ITEM_ID, "second");
		const resume = buildResume(root);
		expect(resume.inProgress.map((entry) => entry.id)).toEqual([
			FIXTURE_REFUSAL_ITEM_ID,
			FIXTURE_ITEM_ID,
		]);
		const text = renderResume(resume);
		expect(text.indexOf(FIXTURE_REFUSAL_ITEM_ID)).toBeLessThan(text.indexOf(FIXTURE_ITEM_ID));
		expect(text.length).toBeLessThanOrEqual(RESUME_MAX_CHARS);
	});
});

async function runSessionEnd(root: string, args: string[]): Promise<void> {
	vi.spyOn(process, "cwd").mockReturnValue(root);
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	await logCommand().parseAsync(["session-end", ...args], { from: "user" });
}

describe("AC5 - session-end --summary / --next", () => {
	it("stores both in details and resume shows them", async () => {
		const root = fixture();
		await runSessionEnd(root, [
			"--item",
			FIXTURE_ITEM_ID,
			"--summary",
			"Parser fixed",
			"--next",
			"Run the suite",
		]);
		const entry = queryLog(root, { action: "session_end" })[0]!;
		expect(entry.details).toMatchObject({ summary: "Parser fixed", next: "Run the suite" });
		const text = renderResume(buildResume(root));
		expect(text).toContain("Parser fixed");
		expect(text).toContain("Run the suite");
	});

	it("without the options session-end writes exactly what it wrote before", async () => {
		const root = fixture();
		await runSessionEnd(root, ["--item", FIXTURE_ITEM_ID]);
		const entry = queryLog(root, { action: "session_end" })[0]!;
		expect(entry.description).toBe("Sessão encerrada");
		expect(entry.details).toEqual({});
	});
});

function tree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			if (statSync(full).isDirectory()) walk(full);
			else out[relative(root, full).replace(/\\/g, "/")] = readFileSync(full, "utf8");
		}
	};
	walk(root);
	return out;
}

describe("AC6 - read only", () => {
	it("leaves the file tree unchanged (ignoring the session log)", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		const strip = (files: Record<string, string>) =>
			Object.fromEntries(
				Object.entries(files).filter(([path]) => !path.startsWith("session-log/")),
			);
		const before = strip(tree(fixtureDir(root)));
		const names = Object.keys(before);
		expect(names).toContain("workflow.json");
		expect(names).toContain("runtime/runs.json");

		renderResume(buildResume(root));
		vi.spyOn(process, "cwd").mockReturnValue(root);
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		await resumeCommand().parseAsync([], { from: "user" });
		await resumeCommand().parseAsync(["--json"], { from: "user" });

		expect(strip(tree(fixtureDir(root)))).toEqual(before);
	});
});

describe("AC7 - last session of the adapters", () => {
	it("is built from the daily session log files, not the legacy session-log.json", () => {
		const root = fixture();
		logEntry(root, "manual", "Daily file entry for the adapter", { itemId: FIXTURE_ITEM_ID });
		expect(readFileSync(jsonlPathForDate(root), "utf8")).toContain("Daily file entry");
		const snapshot = buildHarnessSnapshot(root, {
			workspaceDir: root,
			workflow: loadWorkflow(root)!,
			activeStageId: "code",
		} as never);
		expect(snapshot.lastSession).not.toBeNull();
		expect(snapshot.lastSession!.actionsSummary).toContain("Daily file entry for the adapter");
		const content = formatAdapterContent(snapshot, "claude" as never, {
			source: "workspace" as never,
			displayName: "Claude",
		});
		expect(content).toContain("Daily file entry for the adapter");
	});

	it("does not list the read noise as the session's activity", () => {
		const root = fixture();
		logEntry(root, "manual", "Real work", {});
		logEntry(root, "agent_direction_read", "Direction read", {});
		const snapshot = buildHarnessSnapshot(root, {
			workspaceDir: root,
			workflow: loadWorkflow(root)!,
			activeStageId: "code",
		} as never);
		expect(snapshot.lastSession!.actionsSummary).toContain("Real work");
		expect(snapshot.lastSession!.actionsSummary).not.toContain("agent_direction_read");
	});
});

describe("AC8 - same state as letra direction --item", () => {
	it("item, stage, claim and pending AC equal the direction of the same item", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		const direction = resolveFallbackDirection(root, { itemId: FIXTURE_ITEM_ID });
		const item = buildResume(root).inProgress[0]!;
		expect(item.id).toBe(direction.item!.id);
		expect(item.stage).toBe(direction.item!.stage);
		expect(item.claimedBy).toBe(direction.item!.claimedBy);
		expect(item.claimExecutorId).toBe(direction.item!.claimExecutorId);
		expect(item.claimExpiresAt).toBe(direction.item!.claimExpiresAt);
		expect(item.pendingAC).toEqual(direction.pendingAC);
		expect(item.roleIds).toEqual(direction.roleIds);
	});
});

describe("AC9 - no new MCP tool", () => {
	it("the agent profile does not expose resume", async () => {
		const root = fixture();
		const server = createLetraMcpServer(root, { profile: "agent" });
		const client = new Client({ name: "resume-test", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		try {
			const names = (await client.listTools()).tools.map((tool) => tool.name);
			expect(names.length).toBeGreaterThan(0);
			expect(names.filter((name) => /resume/i.test(name))).toEqual([]);
		} finally {
			await client.close();
			await server.close();
		}
	});
});

describe("--json", () => {
	it("returns the same information, structured", async () => {
		const root = fixture();
		await claim(root, FIXTURE_ITEM_ID);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
			lines.push(String(line));
		});
		await resumeCommand().parseAsync(["--json"], { from: "user" });
		const parsed = JSON.parse(lines.join("\n"));
		expect(parsed.inProgress[0].id).toBe(FIXTURE_ITEM_ID);
		expect(parsed.workspace.dataPath).toBeTruthy();
	});
});
