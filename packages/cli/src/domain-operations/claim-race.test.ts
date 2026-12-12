/**
 * ITEM-141 AC3: claim is transactional. Real processes, each with its own
 * connection to the workspace's `letra.db`, claim the same item at the same
 * moment, all having read the same revision: one claim is accepted, the others
 * are refused, and the item ends with one claimant and one active Run. This
 * replaces the lock-file mechanism of ITEM-58.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backlogAdd } from "../commands/flow-backlog.js";
import { init } from "../commands/init.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { resolveLocalIdentity } from "../identity/service.js";
import { operationalStore } from "../storage/index.js";
import { closeSessionLogHandles } from "../session-log.js";
import { workspaceDirOfFolder } from "../test/workspace-of-folder.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";
import { activateWorkOperation, directionForOperation } from "./service.js";

interface Answer {
	actor: string;
	outcome: string;
	reasonCode: string;
}

const roots: string[] = [];
let previousCwd: string;
beforeEach(() => {
	previousCwd = process.cwd();
	setHumanPresenceConfirmerForTests(async () => null);
	vi.spyOn(console, "log").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
	setHumanPresenceConfirmerForTests(null);
	process.chdir(previousCwd);
	vi.restoreAllMocks();
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function claimInAnotherProcess(project: string, actor: string, executor: string, goFile: string) {
	const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const worker = join(import.meta.dirname, "claim-race-worker.ts");
	return new Promise<Answer>((resolve, reject) => {
		const child = spawn(
			process.execPath,
			["--import", tsx, worker, project, actor, executor, goFile],
			{
				stdio: ["ignore", "pipe", "pipe"],
				// The same isolated home the test runs in: same workspace, same letra.db.
				env: { ...process.env, HOME: homedir(), USERPROFILE: homedir() },
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			try {
				resolve(JSON.parse(stdout.trim().split("\n").pop() ?? "") as Answer);
			} catch {
				reject(new Error(`claimant ${actor} exited ${code}:\n${stdout}${stderr}`));
			}
		});
	});
}

describe("two processes claiming the same item (ITEM-141 AC3)", () => {
	it("accepts exactly one claim and leaves one claimant and one active Run in letra.db", async () => {
		const project = mkdtempSync(join(tmpdir(), "letra-claim-race-"));
		roots.push(project);
		process.chdir(project);
		await init(project, { workspace: `race-${Date.now()}`, yes: true, noTui: true });
		const workspaceDir = workspaceDirOfFolder(project);
		roots.push(workspaceDir);
		await backlogAdd(project, "Race");
		await activateWorkOperation(project, {
			itemId: "ITEM-1",
			actor: resolveLocalIdentity(project).id,
			reason: "teste",
			expectedRevision: directionForOperation(project, { itemId: "ITEM-1" }).revision,
		});

		const goFile = join(project, "go");
		const claimants = [
			claimInAnotherProcess(project, "analyst", "codex-a", goFile),
			claimInAnotherProcess(project, "analyst", "codex-b", goFile),
			claimInAnotherProcess(project, "analyst", "codex-c", goFile),
		];
		// Time for every process to load and read the direction before any of them claims.
		await new Promise((resolve) => setTimeout(resolve, 5_000));
		writeFileSync(goFile, "go");
		const answers = await Promise.all(claimants);

		expect(answers.filter((answer) => answer.outcome === "accepted")).toHaveLength(1);
		expect(answers.filter((answer) => answer.outcome === "rejected")).toHaveLength(2);

		const winner = answers.find((answer) => answer.outcome === "accepted") as Answer;
		const state = operationalStore(project).read();
		const item = state.workflow?.items.find((candidate) => candidate.id === "ITEM-1");
		expect(item?.claimedBy).toBe(winner.actor);
		const winnerExecutor = item?.claimExecutorId;
		expect(["codex-a", "codex-b", "codex-c"]).toContain(winnerExecutor);
		// One Run for the item, and it belongs to the winner.
		const runs = state.runs.filter((run) => run.itemId === "ITEM-1");
		expect(runs).toHaveLength(1);
		expect(runs[0]?.binding.executorId).toBe(winnerExecutor);
		expect(runs[0]?.status).toBe("running");
	}, 120_000);
});
