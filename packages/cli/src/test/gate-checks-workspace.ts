/**
 * Test helper (ITEM-172): a SQLite workspace whose registered folder is a real git
 * repository, with a published flow whose first stage declares gate commands and an
 * item claimed there. Stage, role and gate names are the caller's, so the same tests
 * run a software flow and an editorial one.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createBenchFixture, FIXTURE_ITEM_ID } from "../bench/fixture.js";
import {
	directionForOperation,
	requestPassageOperation,
	runGateChecksOperation,
} from "../domain-operations/service.js";
import { createFileStore } from "../storage/files/file-store.js";
import { sqliteStoreFactory } from "../storage/index.js";
import { createWorkflowDefinition } from "../workflow-versions/service.js";
import { publishSigned } from "./publish-signed.js";
import { fixtureDir } from "./workspace-fixture.js";

export const ITEM = FIXTURE_ITEM_ID;
export const EXECUTOR = "codex:gate";

export interface FlowNames {
	stage: string;
	next: string;
	role: string;
	nextRole: string;
	gate: string;
}

export const SOFTWARE: FlowNames = {
	stage: "code",
	next: "review",
	role: "implementer",
	nextRole: "reviewer",
	gate: "code-reviewed",
};
export const EDITORIAL: FlowNames = {
	stage: "redacao",
	next: "publicacao",
	role: "redator",
	nextRole: "editor",
	gate: "texto-conferido",
};

export interface CommandSpec {
	id: string;
	run: string[];
	timeoutSeconds: number;
}

/** `node run.cjs <what> [args]`, committed in every fixture repository. */
const SCRIPT = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { execFileSync, spawn } = require("node:child_process");
const [what, ...args] = process.argv.slice(2);
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a]);
if (what === "exit") { console.log("out-" + (args[1] ?? "x")); process.exit(Number(args[0])); }
if (what === "log") { appendFileSync(args[0], args[1] + "\\n"); }
if (what === "print") { console.log(args.join(" ")); }
if (what === "env") { console.log(process.env[args[0]], process.cwd(), require("node:os").homedir()); process.exit(1); }
if (what === "contains") { process.exit(readFileSync(args[0], "utf8").includes(args[1]) ? 0 : 1); }
if (what === "write") { writeFileSync(args[0], "changed"); }
if (what === "commit") { git("commit", "--allow-empty", "-m", "during"); }
if (what === "wait") {
	writeFileSync(args[0], String(process.pid));
	const timer = setInterval(() => { if (existsSync(args[1])) { clearInterval(timer); } }, 20);
}
if (what === "grandchild") {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
	writeFileSync(args[0], process.pid + " " + child.pid);
	setInterval(() => {}, 1000);
}
`;

export const command = (id: string, ...args: string[]): CommandSpec => ({
	id,
	run: ["node", "run.cjs", ...args],
	timeoutSeconds: 60,
});
export const passes = (id = "ok"): CommandSpec => command(id, "exit", "0", id);
export const fails = (id = "bad", code = 3): CommandSpec => command(id, "exit", String(code), id);

export function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.com",
			"-c",
			"core.autocrlf=false",
			...args,
		],
		{
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		},
	).trim();
}

export function commit(cwd: string, file = "change.txt", content = `${Date.now()}`): string {
	mkdirSync(dirname(join(cwd, file)), { recursive: true });
	writeFileSync(join(cwd, file), content);
	git(cwd, "add", "-A");
	git(cwd, "commit", "-m", `change ${file}`);
	return git(cwd, "rev-parse", "HEAD");
}

export interface GateWorkspace {
	root: string;
	dir: string;
	names: FlowNames;
	versionId: string;
}

export function flowContent(names: FlowNames, gate: unknown) {
	return {
		name: "Gate commands",
		initialStageId: names.stage,
		stages: [
			{
				id: names.stage,
				allow: [names.role],
				gate,
				transitions: [{ target: names.next, allowPendingAcceptanceCriteria: true }],
			},
			{
				id: names.next,
				allow: [names.nextRole],
				transitions: [{ target: "done", allowPendingAcceptanceCriteria: true }],
			},
			{ id: "done", allow: [names.nextRole], final: true },
		],
	};
}

export function commandsGate(names: FlowNames, commands: CommandSpec[]) {
	return { id: names.gate, type: "automated", check_type: "commands", commands };
}

/** `gate` replaces the commands gate, for a flow without the key. */
export function gateWorkspace(
	commands: CommandSpec[],
	options: { names?: FlowNames; gate?: unknown } = {},
): GateWorkspace {
	const names = options.names ?? SOFTWARE;
	const root = createBenchFixture();
	const dir = fixtureDir(root);
	const harness = join(dir, "harness", "v0.2.0");
	for (const [role, stages] of [
		[names.role, [names.stage]],
		[names.nextRole, [names.next, "done"]],
	] as const)
		writeFileSync(
			join(harness, "roles", `${role}.yaml`),
			`id: ${role}\nlabel: ${role}\nallowedStages:\n${stages.map((stage) => `  - ${stage}\n`).join("")}capabilities:\n  - read_code\n  - write_code\n`,
		);
	// The harness file says the opposite: validation only, and it does not hold the passage.
	writeFileSync(
		join(harness, "gates", `${names.gate}.yaml`),
		`id: ${names.gate}\nname: Harness gate\ntype: automated\nblocking: true\nblocksHandoff: false\ncheck_type: validation\ndescription: harness\n`,
	);
	const created = createWorkflowDefinition(root, {
		name: "Gate commands",
		actor: "human:owner",
		content: flowContent(names, options.gate ?? commandsGate(names, commands)) as never,
	});
	const published = publishSigned(root, created.definition.id, {
		expectedRevision: 1,
		actor: "human:owner",
		reason: "Publish.",
	});

	const file = join(dir, "workflow.json");
	const workflow = JSON.parse(readFileSync(file, "utf8"));
	const item = workflow.items.find((candidate: { id: string }) => candidate.id === ITEM);
	Object.assign(item, {
		stage: names.stage,
		workflowVersionId: published.id,
		workflowVersionNumber: published.number,
		claimedBy: names.role,
		claimedAt: new Date().toISOString(),
		claimExecutorId: EXECUTOR,
		claimCapability: "write_code",
		claimExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
	});
	workflow.stages = [names.stage, names.next, "done"].map((id, order) => ({
		id,
		name: id,
		order,
		zone: id === "done" ? "done" : "doing",
	}));
	writeFileSync(file, JSON.stringify(workflow, null, 2));
	const seed = createFileStore(root).read();
	sqliteStoreFactory(root).apply({
		decide: () => ({ result: null, workflow: seed.workflow!, runs: seed.runs }),
	});

	writeFileSync(join(root, "run.cjs"), SCRIPT);
	git(root, "init", "-q", "-b", "main");
	git(root, "add", "-A");
	git(root, "commit", "-m", "start");
	return { root, dir, names, versionId: published.id };
}

export const state = (w: GateWorkspace) => sqliteStoreFactory(w.root).read();
export const itemOf = (w: GateWorkspace) =>
	state(w).workflow!.items.find((item) => item.id === ITEM)!;
export const recordOf = (w: GateWorkspace) => itemOf(w).gateChecks?.[w.names.gate];
export const revision = (w: GateWorkspace) =>
	directionForOperation(w.root, { itemId: ITEM }).revision;

export function edit(w: GateWorkspace, change: (item: ReturnType<typeof itemOf>) => void): void {
	sqliteStoreFactory(w.root).apply({
		decide: (current) => {
			change(current.workflow!.items.find((item) => item.id === ITEM)!);
			return { result: null, workflow: current.workflow! };
		},
	});
}

export function run(
	w: GateWorkspace,
	overrides: Record<string, unknown> = {},
	onProgress?: (line: string) => void,
) {
	return runGateChecksOperation(
		w.root,
		{
			itemId: ITEM,
			executorId: EXECUTOR,
			codeRoot: w.root,
			actor: w.names.role,
			expectedRevision: revision(w),
			reason: "Rodar o gate",
			...overrides,
		},
		onProgress,
	);
}

export function pass(w: GateWorkspace, overrides: Record<string, unknown> = {}) {
	return requestPassageOperation(w.root, {
		itemId: ITEM,
		targetStageId: w.names.next,
		to: w.names.nextRole,
		executorId: EXECUTOR,
		actor: w.names.role,
		summary: "Pronto",
		evidence: ["tests passed"],
		expectedRevision: revision(w),
		reason: "Passar",
		...overrides,
	});
}
