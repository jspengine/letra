import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	requestTransitionOperation,
	runValidationOperation,
	submitEvidenceOperation,
} from "../domain-operations/service.js";
import { GateChecker } from "../harness/gate-checker.js";
import { setHumanPresenceConfirmerForTests } from "../identity/presence.js";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { PhaseActionRunner } from "../phases/runner.js";
import { closeSessionLogHandles, queryLog } from "../session-log.js";
import {
	command,
	commandsGate,
	commit,
	EDITORIAL,
	edit,
	EXECUTOR,
	fails,
	flowContent,
	type GateWorkspace,
	gateWorkspace,
	git,
	ITEM,
	itemOf,
	pass,
	passes,
	recordOf,
	revision,
	run,
	SOFTWARE,
	state,
} from "../test/gate-checks-workspace.js";
import { publishSigned } from "../test/publish-signed.js";
import {
	createWorkflowDefinition,
	listWorkflowVersions,
	validateWorkflowContent,
} from "../workflow-versions/service.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";

// Every test starts git and the commands themselves; under a loaded machine that takes seconds.
vi.setConfig({ testTimeout: 60_000 });

const folders: string[] = [];
const keep = (w: GateWorkspace) => {
	folders.push(w.root, w.dir);
	return w;
};
const temporary = (name: string) => {
	const dir = mkdtempSync(join(tmpdir(), name));
	folders.push(dir);
	return dir;
};
afterEach(() => {
	vi.unstubAllEnvs();
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const dir of folders.splice(0))
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("ITEM-172 AC1 — the publication validates the commands", () => {
	const ok = passes();
	const gate = (over: Record<string, unknown>) => ({ ...commandsGate(SOFTWARE, [ok]), ...over });
	const cases: Array<[string, unknown, string, string]> = [
		["type is not automated", gate({ type: "external" }), "GATE_COMMANDS_TYPE_INVALID", "type"],
		["type is missing", gate({ type: undefined }), "GATE_COMMANDS_TYPE_INVALID", "type"],
		["no commands", gate({ commands: undefined }), "GATE_COMMANDS_REQUIRED", "commands"],
		["empty commands", gate({ commands: [] }), "GATE_COMMANDS_REQUIRED", "commands"],
		[
			"command without id",
			gate({ commands: [{ ...ok, id: " " }] }),
			"GATE_COMMAND_ID_REQUIRED",
			"commands.0.id",
		],
		["repeated id", gate({ commands: [ok, ok] }), "GATE_COMMAND_ID_DUPLICATE", "commands.1.id"],
		[
			"run is a string",
			gate({ commands: [{ ...ok, run: "npm test" }] }),
			"GATE_COMMAND_RUN_INVALID",
			"commands.0.run",
		],
		[
			"run is empty",
			gate({ commands: [{ ...ok, run: [] }] }),
			"GATE_COMMAND_RUN_INVALID",
			"commands.0.run",
		],
		[
			"blank program",
			gate({ commands: [{ ...ok, run: ["", "x"] }] }),
			"GATE_COMMAND_RUN_INVALID",
			"commands.0.run",
		],
		[
			"argument is not text",
			gate({ commands: [{ ...ok, run: ["npm", 1] }] }),
			"GATE_COMMAND_RUN_INVALID",
			"commands.0.run",
		],
		[
			"no timeout",
			gate({ commands: [{ id: "a", run: ["npm"] }] }),
			"GATE_COMMAND_TIMEOUT_INVALID",
			"commands.0.timeoutSeconds",
		],
		[
			"timeout 0",
			gate({ commands: [{ ...ok, timeoutSeconds: 0 }] }),
			"GATE_COMMAND_TIMEOUT_INVALID",
			"commands.0.timeoutSeconds",
		],
		[
			"timeout 3601",
			gate({ commands: [{ ...ok, timeoutSeconds: 3601 }] }),
			"GATE_COMMAND_TIMEOUT_INVALID",
			"commands.0.timeoutSeconds",
		],
		[
			"fractional timeout",
			gate({ commands: [{ ...ok, timeoutSeconds: 1.5 }] }),
			"GATE_COMMAND_TIMEOUT_INVALID",
			"commands.0.timeoutSeconds",
		],
		[
			"commands without check_type",
			gate({ check_type: undefined }),
			"GATE_COMMANDS_CHECK_TYPE_REQUIRED",
			"check_type",
		],
		[
			"commands with another check_type",
			gate({ check_type: "validation" }),
			"GATE_COMMANDS_CHECK_TYPE_REQUIRED",
			"check_type",
		],
	];
	const w = () => keep(gateWorkspace([ok]));

	it("refuses each invalid declaration on validate and on publish, and creates no version", () => {
		const { root } = w();
		for (const [name, declared, code, field] of cases) {
			const content = flowContent(SOFTWARE, declared) as never;
			const path = `stages.0.gate.${field}`;
			expect(validateWorkflowContent(content), name).toMatchObject({
				valid: false,
				errors: [{ code, path }],
			});
			const draft = createWorkflowDefinition(root, { name, actor: "human:owner", content });
			const publish = () =>
				publishSigned(root, draft.definition.id, {
					expectedRevision: 1,
					actor: "human:owner",
					reason: "x",
				});
			expect(publish, name).toThrow(
				new RegExp(`WORKFLOW_INVALID.*${code}.*${path.replaceAll(".", "\\.")}`),
			);
			expect(listWorkflowVersions(root, draft.definition.id), name).toEqual([]);
		}
	});

	it("accepts the limits", () => {
		const commands = [
			{ ...ok, timeoutSeconds: 1 },
			{ ...passes("b"), timeoutSeconds: 3600 },
		];
		expect(
			validateWorkflowContent(
				flowContent(SOFTWARE, commandsGate(SOFTWARE, commands)) as never,
			),
		).toEqual({ valid: true, errors: [] });
	});
});

describe("ITEM-172 AC2 — success opens the gate, in any kind of flow", () => {
	for (const [kind, names] of [
		["software", SOFTWARE],
		["editorial", EDITORIAL],
	] as const) {
		it(`records the full contract and the passage moves the item (${kind})`, async () => {
			const w = keep(
				gateWorkspace(
					[command("texto", "contains", "artigo.md", "Fontes"), passes("dois")],
					{ names },
				),
			);
			const tested = commit(w.root, "artigo.md", "Texto.\n\nFontes: a lista.\n");
			const lines: string[] = [];
			const before = revision(w);
			const result = await run(w, {}, (line) => lines.push(line));

			expect(result).toMatchObject({
				outcome: "accepted",
				reasonCode: "GATE_CHECKS_PASSED",
				beforeRevision: before,
			});
			const record = recordOf(w)!;
			expect(record).toEqual({
				schemaVersion: "1",
				gateId: names.gate,
				workflowVersionId: w.versionId,
				commit: tested,
				branch: "main",
				root: expect.any(String),
				executorId: EXECUTOR,
				startedAt: expect.any(String),
				finishedAt: expect.any(String),
				outcome: "passed",
				commands: [
					{ id: "texto", exitCode: 0, durationMs: expect.any(Number), outputTail: "" },
					{
						id: "dois",
						exitCode: 0,
						durationMs: expect.any(Number),
						outputTail: "out-dois",
					},
				],
			});
			expect(lines).toHaveLength(4);
			expect(result.afterRevision).toBe(revision(w));

			expect(pass(w)).toMatchObject({ outcome: "accepted", reasonCode: "PASSAGE_COMPLETED" });
			expect(itemOf(w).stage).toBe(names.next);
			const passage = queryLog(w.root, { itemId: ITEM, limit: 50 }).find(
				(entry) => entry.details?.reasonCode === "PASSAGE_COMPLETED",
			);
			expect(passage?.details?.gateCheckedCommit).toBe(tested);
		});
	}

	it("runs through the platform's own launcher: npm is a .cmd on Windows", async () => {
		const w = keep(
			gateWorkspace([
				{ id: "npm", run: ["npm", "run", "check", "--", "with space"], timeoutSeconds: 60 },
			]),
		);
		commit(
			w.root,
			"package.json",
			JSON.stringify({
				name: "x",
				version: "1.0.0",
				scripts: { check: "node run.cjs print" },
			}),
		);
		expect(await run(w)).toMatchObject({ outcome: "accepted" });
		expect(recordOf(w)!.commands[0]!.outputTail).toContain("with space");
	});
});

describe("ITEM-172 AC3 — a failure closes the gate", () => {
	it("stops at the first failure and says which command, its code and the end of its output", async () => {
		const outside = join(temporary("letra-gate-log-"), "ran");
		const w = keep(
			gateWorkspace([
				passes("um"),
				fails("dois", 7),
				command("tres", "log", outside, "tres"),
			]),
		);
		const direct = await run(w);
		expect(direct).toMatchObject({
			outcome: "rejected",
			reasonCode: "GATE_CHECKS_FAILED",
			humanRequired: false,
		});
		expect(recordOf(w)!.commands.map((entry) => [entry.id, entry.exitCode])).toEqual([
			["um", 0],
			["dois", 7],
		]);

		const refused = pass(w);
		expect(refused).toMatchObject({ outcome: "rejected", reasonCode: "GATE_CHECKS_FAILED" });
		for (const part of ['"dois"', "código 7", "out-dois"])
			expect(refused.reason).toContain(part);
		expect(itemOf(w).stage).toBe("code");
		expect(existsSync(outside)).toBe(false);
	});
});

/** The four paths that ask about a gate, as [allowed, reasonCode]. */
async function everyPath(w: GateWorkspace): Promise<Record<string, [boolean, string | undefined]>> {
	const item = itemOf(w);
	const transition = await requestTransitionOperation(w.root, {
		itemId: ITEM,
		targetStageId: w.names.next,
		actor: w.names.role,
		expectedRevision: revision(w),
		reason: "x",
	});
	const phase = new PhaseActionRunner().execPhase(w.root, item, {
		id: "p",
		label: "p",
		description: "",
		actions: [{ type: "wait-human", gate: w.names.gate }],
	} as never);
	const now = Date.now();
	const orchestrated = await new Orchestrator({
		root: w.root,
		gateway: { emitHandoff: async () => ({ ok: true }) } as never,
	} as never).emitHandoff({
		itemId: ITEM,
		from: w.names.role,
		to: w.names.nextRole,
		summary: "x",
		evidence: [],
		executorId: EXECUTOR,
		timestamp: new Date(now).toISOString(),
		expiresAt: new Date(now + 60_000).toISOString(),
	} as never);
	const passage = pass(w);
	return {
		passage: [
			passage.outcome === "accepted",
			passage.outcome === "accepted" ? undefined : passage.reasonCode,
		],
		// A transition checks the gate first. This refusal comes after it, so the gate opened.
		transition:
			transition.reasonCode === "PENDING_ACCEPTANCE_CRITERIA"
				? [true, undefined]
				: [false, transition.reasonCode],
		orchestrator: [orchestrated.success, orchestrated.reasonCode],
		phase: [phase.ok, phase.reasonCode],
	};
}
const everywhere = (answer: [boolean, string | undefined]) => ({
	passage: answer,
	transition: answer,
	orchestrator: answer,
	phase: answer,
});

describe("ITEM-172 AC4 — one answer on every path", () => {
	it("missing, failed, stale and passed are the same for all four, with blocksHandoff: false in the harness", async () => {
		const w = keep(gateWorkspace([command("texto", "contains", "a.md", "pronto")]));
		commit(w.root, "a.md", "rascunho");
		expect(await everyPath(w)).toEqual(everywhere([false, "GATE_CHECKS_MISSING"]));
		await run(w);
		expect(await everyPath(w)).toEqual(everywhere([false, "GATE_CHECKS_FAILED"]));
		commit(w.root, "a.md", "pronto");
		expect(await everyPath(w)).toEqual(everywhere([false, "GATE_CHECKS_STALE"]));
		await run(w);
		expect(await everyPath(w)).toEqual(everywhere([true, undefined]));
	});

	it("holds also when the harness has no gate with that id", async () => {
		const names = { ...SOFTWARE, gate: "so-na-versao" };
		const w = keep(gateWorkspace([passes()], { names }));
		rmSync(join(w.dir, "harness", "v0.2.0", "gates", "so-na-versao.yaml"));
		expect(await everyPath(w)).toEqual(everywhere([false, "GATE_CHECKS_MISSING"]));
	});
});

describe("ITEM-172 AC7 — a version that cannot be read keeps the gate closed", () => {
	it("refuses in the check and in the handoff, as a missing version", () => {
		const w = keep(gateWorkspace([passes()]));
		edit(w, (item) => {
			item.workflowVersionId = "version-gone";
		});
		const checker = new GateChecker(w.root);
		const closed = { allowed: false, reasonCode: "WORKFLOW_VERSION_NOT_FOUND" };
		expect(checker.check(w.names.gate, itemOf(w))).toMatchObject(closed);
		// The orchestrator asks by the stage: no gate in the live workflow must not mean "open".
		expect(
			checker.checkHandoffAllowed(checker.stageGateId(itemOf(w))!, itemOf(w)),
		).toMatchObject(closed);
	});
});

describe("ITEM-172 AC5 — an old result is worth nothing", () => {
	const passed = async () => {
		const w = keep(gateWorkspace([passes()]));
		const worktree = join(temporary("letra-gate-wt-"), "wt");
		git(w.root, "worktree", "add", "-q", "-b", "feature", worktree);
		expect(await run(w, { codeRoot: worktree })).toMatchObject({ outcome: "accepted" });
		return { w, worktree };
	};
	const changes: Array<[string, (at: { w: GateWorkspace; worktree: string }) => void]> = [
		["a new commit", ({ worktree }) => void commit(worktree)],
		[
			"an uncommitted change",
			({ worktree }) => writeFileSync(join(worktree, "run.cjs"), "// edited"),
		],
		["a new file", ({ worktree }) => writeFileSync(join(worktree, "novo.txt"), "x")],
		[
			"the tested folder removed",
			({ w, worktree }) => void git(w.root, "worktree", "remove", worktree),
		],
		[
			"another version of the flow",
			({ w }) => {
				const next = createWorkflowDefinition(w.root, {
					name: "Next",
					actor: "human:owner",
					content: flowContent(SOFTWARE, commandsGate(SOFTWARE, [passes()])) as never,
				});
				const version = publishSigned(w.root, next.definition.id, {
					expectedRevision: 1,
					actor: "human:owner",
					reason: "x",
				});
				edit(w, (item) => {
					item.workflowVersionId = version.id;
				});
			},
		],
	];
	for (const [name, change] of changes)
		it(`refuses after ${name}`, async () => {
			const at = await passed();
			change(at);
			expect(pass(at.w)).toMatchObject({
				outcome: "rejected",
				reasonCode: "GATE_CHECKS_STALE",
			});
			expect(itemOf(at.w).stage).toBe("code");
		});
});

describe("ITEM-172 AC5/AC7 — a change git was told not to show is still a change", () => {
	const hide: Array<[string, (root: string, file: string, content: string) => void]> = [
		...["--assume-unchanged", "--skip-worktree"].map(
			(flag): [string, (root: string, file: string, content: string) => void] => [
				flag,
				(root, file, content) => {
					git(root, "update-index", flag, file);
					writeFileSync(join(root, file), content);
				},
			],
		),
		[
			"same size and same dates",
			(root, file, content) => {
				const path = join(root, file);
				const old = new Date(Date.now() - 86_400_000);
				utimesSync(path, old, old);
				git(root, "update-index", "--refresh");
				const { atime, mtime } = statSync(path);
				writeFileSync(path, content);
				utimesSync(path, atime, mtime);
			},
		],
	];
	for (const [name, change] of hide) {
		it(`${name}: the commands do not run`, async () => {
			const w = keep(gateWorkspace([command("texto", "contains", "a.md", "pronto")]));
			commit(w.root, "a.md", "falta!");
			change(w.root, "a.md", "pronto");
			const refused = await run(w);
			expect(refused).toMatchObject({
				outcome: "rejected",
				reasonCode: "GATE_CHECKS_DIRTY",
				humanRequired: false,
			});
			expect(refused.reason).toContain("a.md");
			expect(recordOf(w)).toBeUndefined();
		});

		it(`${name}: a result from before does not hold`, async () => {
			const w = keep(gateWorkspace([command("texto", "contains", "a.md", "pronto")]));
			commit(w.root, "a.md", "pronto");
			expect(await run(w)).toMatchObject({ outcome: "accepted" });
			change(w.root, "a.md", "falta!");
			expect(pass(w)).toMatchObject({ reasonCode: "GATE_CHECKS_STALE" });
		});
	}

	it("line endings git converts are not a change", async () => {
		const w = keep(gateWorkspace([passes()]));
		commit(w.root, ".gitattributes", "*.md text eol=crlf\n");
		commit(w.root, "a.md", "um\r\ndois\r\n");
		git(w.root, "update-index", "--assume-unchanged", "a.md");
		expect(await run(w)).toMatchObject({ outcome: "accepted" });
	});

	it("the next command shows the file and undoes the mark", async () => {
		const w = keep(gateWorkspace([passes()]));
		commit(w.root, "a.md", "um");
		git(w.root, "update-index", "--skip-worktree", "a.md");
		writeFileSync(join(w.root, "a.md"), "dois");
		const refused = await run(w);
		expect(refused.nextCommand).toBe("git ls-files -v");
		expect(git(w.root, "ls-files", "-v")).toContain("S a.md");
		git(w.root, "update-index", "--no-skip-worktree", "a.md");
		expect(git(w.root, "status", "--short")).toContain("a.md");
	});
});

describe("ITEM-172 — an administrative transition says which commit the gate accepted", () => {
	it("keeps the tested commit in the audit", async () => {
		const w = keep(gateWorkspace([passes()]));
		const tested = git(w.root, "rev-parse", "HEAD");
		await run(w);
		setHumanPresenceConfirmerForTests(async () => null);
		const moved = await requestTransitionOperation(w.root, {
			itemId: ITEM,
			targetStageId: w.names.next,
			actor: "human:owner",
			expectedRevision: revision(w),
			reason: "x",
			force: true,
		}).finally(() => setHumanPresenceConfirmerForTests(null));
		expect(moved).toMatchObject({ outcome: "accepted" });
		const entry = queryLog(w.root, { itemId: ITEM }).find(
			(candidate) => candidate.id === moved.auditId,
		);
		expect(entry?.details?.gateCheckedCommit).toBe(tested);
	});
});

describe("ITEM-172 AC6 — only Letra's own run opens the gate", () => {
	it("evidence sent by the agent does not", async () => {
		const w = keep(gateWorkspace([passes()]));
		const sent = await submitEvidenceOperation(w.root, {
			itemId: ITEM,
			executorId: EXECUTOR,
			actor: w.names.role,
			expectedRevision: revision(w),
			reason: "x",
			evidence: [
				{ kind: "test", value: "npm test: all passed", source: "npm test", exitCode: 0 },
			],
		});
		expect(sent.outcome).toBe("accepted");
		expect(pass(w)).toMatchObject({ outcome: "rejected", reasonCode: "GATE_CHECKS_MISSING" });
	});

	it("an accepted validation does not", async () => {
		const w = keep(gateWorkspace([passes()]));
		await runValidationOperation(w.root, {
			itemId: ITEM,
			executorId: EXECUTOR,
			actor: w.names.role,
			expectedRevision: revision(w),
			reason: "x",
		});
		edit(w, (item) => {
			item.validation = { ...item.validation!, outcome: "accepted" };
		});
		expect(pass(w)).toMatchObject({ outcome: "rejected", reasonCode: "GATE_CHECKS_MISSING" });
	});

	it("an executor without the claim cannot run the commands", async () => {
		const ran = join(temporary("letra-gate-log-"), "ran");
		const w = keep(gateWorkspace([command("log", "log", ran, "x")]));
		expect(await run(w, { executorId: "codex:other" })).toMatchObject({
			outcome: "rejected",
			reasonCode: "CLAIM_REQUIRED",
		});
		edit(w, (item) => {
			item.claimExpiresAt = new Date(Date.now() - 1000).toISOString();
		});
		expect(await run(w)).toMatchObject({ outcome: "rejected", reasonCode: "CLAIM_EXPIRED" });
		expect(existsSync(ran)).toBe(false);
		expect(recordOf(w)).toBeUndefined();
	});
});

describe("ITEM-172 AC7 — in doubt, refuse", () => {
	it("time limit: refuses and leaves no process of the tree alive", async () => {
		const pids = join(temporary("letra-gate-pids-"), "pids");
		const slow = { ...command("lento", "grandchild", pids), timeoutSeconds: 3 };
		const w = keep(gateWorkspace([slow]));
		expect(await run(w)).toMatchObject({
			outcome: "rejected",
			reasonCode: "GATE_CHECKS_TIMEOUT",
		});
		const started = readFileSync(pids, "utf8").split(" ").map(Number);
		expect(started).toHaveLength(2);
		await vi.waitFor(() => expect(started.filter(alive)).toEqual([]), { timeout: 5000 });
		expect(pass(w)).toMatchObject({ reasonCode: "GATE_CHECKS_TIMEOUT" });
	}, 30_000);

	it("a program that does not exist", async () => {
		const w = keep(
			gateWorkspace([{ id: "x", run: ["letra-no-such-program"], timeoutSeconds: 5 }]),
		);
		expect(await run(w)).toMatchObject({ reasonCode: "GATE_CHECKS_COMMAND_UNAVAILABLE" });
		expect(pass(w)).toMatchObject({ reasonCode: "GATE_CHECKS_COMMAND_UNAVAILABLE" });
	});

	it("a folder outside the workspace, one that does not exist, one without git", async () => {
		const w = keep(gateWorkspace([passes()]));
		const foreign = temporary("letra-gate-foreign-");
		git(foreign, "init", "-q");
		commit(foreign);
		for (const codeRoot of [foreign, join(foreign, "missing")])
			expect(await run(w, { codeRoot }), codeRoot).toMatchObject({
				reasonCode: "GATE_CHECKS_ROOT_INVALID",
			});
		rmSync(join(w.root, ".git"), { recursive: true, force: true, maxRetries: 5 });
		expect(await run(w)).toMatchObject({ reasonCode: "GATE_CHECKS_ROOT_INVALID" });
		expect(recordOf(w)).toBeUndefined();
	});

	it("changes before and changes made by a command", async () => {
		const w = keep(gateWorkspace([command("suja", "write", "gerado.txt")]));
		writeFileSync(join(w.root, "novo.txt"), "x");
		expect(await run(w)).toMatchObject({
			reasonCode: "GATE_CHECKS_DIRTY",
			nextCommand: "git status --short",
		});
		rmSync(join(w.root, "novo.txt"));
		expect(await run(w)).toMatchObject({ reasonCode: "GATE_CHECKS_DIRTY" });
		expect(recordOf(w)).toBeUndefined();
	});

	it("a commit made while the commands run keeps the previous record", async () => {
		const w = keep(gateWorkspace([command("commit", "commit")]));
		const previous = { schemaVersion: "1", marker: "previous" } as never;
		edit(w, (item) => {
			item.gateChecks = { [w.names.gate]: previous };
		});
		expect(await run(w)).toMatchObject({ reasonCode: "GATE_CHECKS_COMMIT_CHANGED" });
		expect(recordOf(w)).toEqual(previous);
	});

	it("an item that changes hands while the commands run", async () => {
		const files = temporary("letra-gate-wait-");
		const w = keep(
			gateWorkspace([command("espera", "wait", join(files, "started"), join(files, "go"))]),
		);
		const running = run(w);
		await vi.waitFor(() => expect(existsSync(join(files, "started"))).toBe(true), {
			timeout: 10_000,
		});
		edit(w, (item) => {
			item.claimExecutorId = "codex:other";
		});
		const before = state(w);
		writeFileSync(join(files, "go"), "");
		expect(await running).toMatchObject({
			outcome: "rejected",
			reasonCode: "GATE_CHECKS_DISCARDED",
		});
		expect(state(w)).toEqual(before);
	}, 30_000);
});

describe("ITEM-172 AC10 — clean refusals and compatibility", () => {
	it("a stage without commands refuses the operation and keeps the harness rule", async () => {
		const w = keep(gateWorkspace([], { gate: SOFTWARE.gate }));
		expect(await run(w)).toMatchObject({
			outcome: "rejected",
			reasonCode: "GATE_CHECK_UNCONFIGURED",
		});
		// blocksHandoff: false in the harness: the passage goes on as it always did.
		expect(pass(w)).toMatchObject({ outcome: "accepted" });
	});

	it("hides secrets, the home and the workspace folder from what it stores and answers", async () => {
		vi.stubEnv("DEPLOY_TOKEN", "s3gr3d0-valor");
		const w = keep(gateWorkspace([command("env", "env", "DEPLOY_TOKEN")]));
		const answer = await run(w);
		const refused = pass(w);
		const log = queryLog(w.root, { itemId: ITEM, limit: 50 });
		const shown = JSON.stringify([
			answer.reason,
			answer.gateChecks,
			refused.reason,
			recordOf(w)!.commands,
			log,
		]);
		expect(shown).toContain("<oculto>");
		for (const secret of [
			"s3gr3d0-valor",
			homedir(),
			homedir().replaceAll("\\", "/"),
			JSON.stringify(homedir()).slice(1, -1),
		])
			expect(shown).not.toContain(secret);
		expect(recordOf(w)!.commands[0]!.outputTail).not.toContain(w.root);
	});

	it("keeps only the end of a long output", async () => {
		const w = keep(
			gateWorkspace([
				{
					id: "longo",
					run: ["node", "-e", "console.log('a'.repeat(200000) + 'fim')"],
					timeoutSeconds: 30,
				},
			]),
		);
		await run(w);
		const tail = recordOf(w)!.commands[0]!.outputTail;
		expect(tail).toHaveLength(2000);
		expect(tail.endsWith("fim")).toBe(true);
	});
});
