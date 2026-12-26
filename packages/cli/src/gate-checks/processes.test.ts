/** ITEM-172 AC8, AC9, AC10 and AC11 with real processes: the CLI, the MCP server and crashes. */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compactOperationResult } from "../domain-operations/compact-result.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { closeSessionLogHandles } from "../session-log.js";
import {
	command,
	commit,
	edit,
	EXECUTOR,
	fails,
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
	state,
} from "../test/gate-checks-workspace.js";
import { clearWorkspaceCache } from "../workspace/resolver.js";

const folders: string[] = [];
const temporary = (name: string) => {
	const dir = mkdtempSync(join(tmpdir(), name));
	folders.push(dir);
	return dir;
};
const workspace = (...args: Parameters<typeof gateWorkspace>) => {
	const w = gateWorkspace(...args);
	folders.push(w.root, w.dir);
	return w;
};
afterEach(() => {
	closeSessionLogHandles();
	clearWorkspaceCache();
	for (const dir of folders.splice(0))
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

interface Ended {
	code: number | null;
	stdout: string;
	stderr: string;
}

const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const SRC = join(import.meta.dirname, "..");

function node(script: string, args: string[], cwd: string): Promise<Ended> {
	return new Promise((finish, reject) => {
		const child = spawn(process.execPath, ["--import", TSX, join(SRC, script), ...args], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, HOME: homedir(), USERPROFILE: homedir() },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		// `close` has the whole output. A command that outlives a killed Letra can hold the pipes,
		// so after `exit` the wait is short.
		const done = (code: number | null) => finish({ code, stdout, stderr });
		child.on("close", done);
		child.on("exit", (code) => setTimeout(() => done(code), 3000));
	});
}
/** The person's folder, however it is spelled: `C:\\Users\\x`, `C:/Users/x` or escaped in JSON. */
const expectNoHome = (text: string) => {
	const plain = (value: string) => value.replace(/\\+/g, "/").toLowerCase();
	expect(plain(text)).not.toContain(plain(homedir()));
};
const letra = (cwd: string, args: string[]) => node("index.ts", args, cwd);
const answer = (ended: Ended) => {
	expect(ended.stdout, ended.stderr).toContain("{");
	return JSON.parse(ended.stdout.slice(ended.stdout.indexOf("{")));
};
/** The words of a command line Letra printed, the way a shell splits them. */
const words = (line: string) =>
	[...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
const letraLine = (cwd: string, line: string) => {
	const [program, ...args] = words(line);
	expect(program, line).toBe("letra");
	return letra(cwd, args);
};

function withWorktree(w: GateWorkspace) {
	const worktree = join(temporary("letra-gate-wt-"), "wt");
	git(w.root, "worktree", "add", "-q", "-b", "feature/item", worktree);
	return worktree;
}

describe("ITEM-172 AC8 — the commands run in the caller's checkout", () => {
	const inWorktree = () => {
		const w = workspace([command("pasta", "contains", "so-no-worktree.txt", "sim")]);
		const worktree = withWorktree(w);
		return { w, worktree, head: commit(worktree, "so-no-worktree.txt", "sim") };
	};

	it("CLI: the current folder is the checkout", async () => {
		const { w, worktree, head } = inWorktree();
		const args = (rev: string) => [
			"operation",
			"run-gate-checks",
			ITEM,
			"--actor",
			w.names.role,
			"--executor",
			EXECUTOR,
			"--expected-revision",
			rev,
			"--reason",
			"gate",
		];
		const inMain = await letra(w.root, args(revision(w)));
		expect(inMain.code).toBe(1);
		expect(answer(inMain)).toMatchObject({ reasonCode: "GATE_CHECKS_FAILED" });

		const ended = await letra(worktree, args(revision(w)));
		expect(ended.code, ended.stderr).toBe(0);
		expect(ended.stderr).toContain("[1/1] pasta");
		expectNoHome(inMain.stdout + inMain.stderr);
		expectNoHome(ended.stdout + ended.stderr);
		const shown = answer(ended);
		expect(shown.workspace).toMatchObject({
			id: expect.any(String),
			path: expect.stringContaining(basename(w.dir)),
		});
		expect(shown).toMatchObject({
			outcome: "accepted",
			gateChecks: { commit: head, branch: "feature/item" },
		});
		expect(recordOf(w)).toMatchObject({
			commit: head,
			branch: "feature/item",
			outcome: "passed",
		});
	}, 120_000);

	it("MCP: the folder is a parameter", async () => {
		const { w, worktree, head } = inWorktree();
		const server = createLetraMcpServer(w.root, { profile: "agent" });
		const client = new Client({ name: "claude-code", version: "1.0.0" });
		const [mine, theirs] = InMemoryTransport.createLinkedPair();
		await server.connect(theirs);
		await client.connect(mine);
		const call = async (root?: string) => {
			const sent = await client.callTool({
				name: "run_gate_checks",
				arguments: {
					itemId: ITEM,
					executorId: EXECUTOR,
					expectedRevision: revision(w),
					reason: "gate",
					...(root ? { root } : {}),
				},
			});
			const answered = sent as { isError?: boolean; content: Array<{ text: string }> };
			expectNoHome(JSON.stringify(answered));
			return answered;
		};
		try {
			expect((await call()).isError).toBe(true);
			expect(JSON.parse((await call(w.root)).content[0]!.text)).toMatchObject({
				reasonCode: "GATE_CHECKS_FAILED",
			});
			expect(JSON.parse((await call(worktree)).content[0]!.text)).toMatchObject({
				outcome: "accepted",
				gateChecks: { commit: head, branch: "feature/item" },
			});
		} finally {
			await client.close();
			await server.close();
		}
		expect(recordOf(w)).toMatchObject({ commit: head, branch: "feature/item" });
	}, 120_000);
});

describe("ITEM-172 AC9 — interruption and concurrency", () => {
	const worker = (w: GateWorkspace, cwd: string, moment: string) =>
		node("test/gate-checks-worker.ts", [cwd, ITEM, w.names.role, EXECUTOR, moment], cwd);

	// Two commands print four lines: start 1, end 1, start 2, end 2.
	for (const [name, moment] of [
		["before the first command", "0"],
		["between two commands", "1"],
		["before the last command", "2"],
		["after the last command", "3"],
		["right before the write", "before-write"],
	] as const)
		it(`killed ${name}: nothing changed, and running again finishes`, async () => {
			const w = workspace([passes("um"), passes("dois")]);
			const before = state(w);
			expect((await worker(w, w.root, moment)).stdout).toBe("");
			expect(state(w)).toEqual(before);
			expect(pass(w)).toMatchObject({ reasonCode: "GATE_CHECKS_MISSING" });
			expect(answer(await worker(w, w.root, "never"))).toMatchObject({ outcome: "accepted" });
			expect(pass(w)).toMatchObject({ outcome: "accepted" });
		}, 120_000);

	it("killed during a command: nothing changed, and running again finishes", async () => {
		const w = workspace([command("espera", "wait", "started.local", "go.local")]);
		commit(w.root, ".gitignore", "*.local\n");
		const before = state(w);
		const child = spawn(
			process.execPath,
			[
				"--import",
				TSX,
				join(SRC, "test/gate-checks-worker.ts"),
				w.root,
				ITEM,
				w.names.role,
				EXECUTOR,
				"never",
			],
			{
				cwd: w.root,
				stdio: "ignore",
				env: { ...process.env, HOME: homedir(), USERPROFILE: homedir() },
			},
		);
		const gone = new Promise((done) => child.once("exit", done));
		await vi.waitFor(() => expect(existsSync(join(w.root, "started.local"))).toBe(true), {
			timeout: 40_000,
		});
		child.kill("SIGKILL");
		await gone;
		writeFileSync(join(w.root, "go.local"), "");
		expect(state(w)).toEqual(before);
		expect(answer(await worker(w, w.root, "never"))).toMatchObject({ outcome: "accepted" });
	}, 120_000);

	it("killed right after the write: the result is the one that happened", async () => {
		const w = workspace([passes()]);
		await worker(w, w.root, "after-write");
		expect(recordOf(w)).toMatchObject({ outcome: "passed", commands: [{ exitCode: 0 }] });
		expect(pass(w)).toMatchObject({ outcome: "accepted" });
	}, 120_000);

	it("two processes at once: the last to finish wins, and nothing else changes", async () => {
		const w = workspace([
			command("espera", "wait", "started.local", "go.local"),
			command("texto", "contains", "a.md", "pronto"),
		]);
		commit(w.root, ".gitignore", "*.local\n");
		commit(w.root, "a.md", "rascunho");
		const good = withWorktree(w);
		const head = commit(good, "a.md", "pronto");
		edit(w, (item) => {
			item.gateChecks = { outro: { marker: true } as never };
		});
		const before = state(w);

		const failing = worker(w, w.root, "never");
		const passing = worker(w, good, "never");
		// A process that ends before its command starts says why here, instead of a bare timeout.
		for (const [dir, ending] of [
			[w.root, failing],
			[good, passing],
		] as const) {
			let ended: Ended | undefined;
			void ending.then((result) => {
				ended = result;
			});
			await vi.waitFor(
				() => {
					if (!existsSync(join(dir, "started.local")))
						throw new Error(
							`${dir === good ? "worktree" : "root"}: ${ended ? `ended ${JSON.stringify(ended)}` : "still running, no command started"}`,
						);
				},
				{ timeout: 40_000 },
			);
		}
		writeFileSync(join(good, "go.local"), "");
		expect(answer(await passing)).toMatchObject({ outcome: "accepted" });
		expect(recordOf(w)).toMatchObject({ outcome: "passed", commit: head });
		writeFileSync(join(w.root, "go.local"), "");
		expect(answer(await failing)).toMatchObject({ reasonCode: "GATE_CHECKS_FAILED" });
		expect(recordOf(w)).toMatchObject({ outcome: "failed", branch: "main" });
		expect(pass(w)).toMatchObject({ reasonCode: "GATE_CHECKS_FAILED" });

		const after = state(w);
		const { [w.names.gate]: _mine, ...others } = itemOf(w).gateChecks!;
		expect(others).toEqual({ outro: { marker: true } });
		edit(w, (item) => {
			item.gateChecks = { outro: { marker: true } as never };
		});
		expect(state(w).workflow!.items).toEqual(before.workflow!.items);
		expect(after.runs).toEqual(before.runs);
	}, 120_000);
});

describe("ITEM-172 AC10 — every refusal is clean and its next command works", () => {
	/** Everything but this gate's record and the document's write time. */
	const rest = (w: GateWorkspace) => {
		const { workflow, runs } = structuredClone(state(w));
		for (const item of workflow!.items) if (item.id === ITEM) item.gateChecks = undefined;
		return JSON.parse(JSON.stringify({ workflow: { ...workflow, updatedAt: "" }, runs }));
	};
	const waiting = async (w: GateWorkspace, during: () => void) => {
		const running = run(w);
		await vi.waitFor(() => expect(existsSync(join(w.root, "started.local"))).toBe(true), {
			timeout: 40_000,
		});
		during();
		writeFileSync(join(w.root, "go.local"), "");
		return running;
	};
	const held = () => {
		const w = workspace([command("espera", "wait", "started.local", "go.local")]);
		commit(w.root, ".gitignore", "*.local\n");
		return w;
	};
	type Refusal = {
		reasonCode: string;
		reason: string;
		humanRequired?: boolean;
		nextCommand?: string;
	};
	const cases: Array<
		[
			string,
			() => Promise<{
				w: GateWorkspace;
				refuse: () => Promise<Refusal> | Refusal;
				changes?: boolean;
			}>,
		]
	> = [
		[
			"GATE_CHECKS_MISSING",
			async () => {
				const w = workspace([passes()]);
				return { w, refuse: () => pass(w) as Refusal };
			},
		],
		[
			"GATE_CHECKS_STALE",
			async () => {
				const w = workspace([passes()]);
				await run(w);
				commit(w.root);
				return { w, refuse: () => pass(w) as Refusal };
			},
		],
		[
			"GATE_CHECKS_FAILED",
			async () => {
				const w = workspace([fails()]);
				return { w, refuse: async () => (await run(w)) as Refusal };
			},
		],
		[
			"GATE_CHECKS_TIMEOUT",
			async () => {
				const w = workspace([{ ...held0(), timeoutSeconds: 1 }]);
				commit(w.root, ".gitignore", "*.local\n");
				return { w, refuse: async () => (await run(w)) as Refusal };
			},
		],
		[
			"GATE_CHECKS_COMMAND_UNAVAILABLE",
			async () => {
				const w = workspace([
					{ id: "x", run: ["letra-no-such-program"], timeoutSeconds: 5 },
				]);
				return { w, refuse: async () => (await run(w)) as Refusal };
			},
		],
		[
			"GATE_CHECKS_ROOT_INVALID",
			async () => {
				const w = workspace([passes()]);
				const foreign = temporary("letra-gate-foreign-");
				return { w, refuse: async () => (await run(w, { codeRoot: foreign })) as Refusal };
			},
		],
		[
			"GATE_CHECKS_DIRTY",
			async () => {
				const w = workspace([passes()]);
				writeFileSync(join(w.root, "novo.txt"), "x");
				return { w, refuse: async () => (await run(w)) as Refusal };
			},
		],
		[
			"GATE_CHECKS_COMMIT_CHANGED",
			async () => {
				const w = held();
				return {
					w,
					refuse: async () => (await waiting(w, () => void commit(w.root))) as Refusal,
				};
			},
		],
		[
			"GATE_CHECKS_DISCARDED",
			async () => {
				const w = held();
				const change = () =>
					edit(w, (item) => {
						item.claimExecutorId = "codex:other";
					});
				return {
					w,
					refuse: async () => (await waiting(w, change)) as Refusal,
					changes: true,
				};
			},
		],
	];
	const held0 = () => command("espera", "wait", "started.local", "never.local");

	for (const [code, prepare] of cases)
		it(code, async () => {
			const scenario = await prepare();
			const { w } = scenario;
			const before = rest(w);
			const refusal = await scenario.refuse();
			expect(refusal).toMatchObject({
				outcome: "rejected",
				reasonCode: code,
				humanRequired: false,
			});
			// In DISCARDED the test itself changed the claim; the operation must not add to that.
			if (!scenario.changes) expect(rest(w)).toEqual(before);
			else expect(recordOf(w)).toBeUndefined();
			expectNoHome(JSON.stringify(compactOperationResult(refusal as never)));

			const next = refusal.nextCommand!;
			if (next.startsWith("git ")) {
				expect(git(w.root, ...words(next).slice(1))).toContain("novo.txt");
				return;
			}
			const ended = await letraLine(w.root, next);
			// The command is accepted in this state; what the project's own check answers is another matter.
			const own = [
				"GATE_CHECKS_FAILED",
				"GATE_CHECKS_TIMEOUT",
				"GATE_CHECKS_COMMAND_UNAVAILABLE",
			];
			if (own.includes(code)) expect(answer(ended).reasonCode, next).toBe(code);
			else expect(ended.code, `${next}\n${ended.stdout}${ended.stderr}`).toBe(0);
		}, 120_000);

	it("without a live claim, the next command takes the claim and the checks run after it", async () => {
		const w = workspace([passes()]);
		edit(w, (item) => {
			item.claimExpiresAt = new Date(Date.now() - 1000).toISOString();
		});
		const refusal = (await run(w)) as Refusal;
		expect(refusal).toMatchObject({ reasonCode: "CLAIM_EXPIRED" });
		const claimed = await letraLine(w.root, refusal.nextCommand!);
		expect(claimed.code, `${refusal.nextCommand}\n${claimed.stdout}${claimed.stderr}`).toBe(0);
		expect(await run(w, { executorId: itemOf(w).claimExecutorId })).toMatchObject({
			outcome: "accepted",
		});
	}, 120_000);
});

describe("ITEM-172 AC11 — the documented command is the tested command", () => {
	it("runs the line the changelog teaches", async () => {
		const changelog = readFileSync(join(SRC, "..", "CHANGELOG.md"), "utf8");
		const line = /^\s*(letra operation run-gate-checks .*)$/m.exec(changelog)?.[1];
		expect(line).toBeDefined();
		const w = workspace([passes()]);
		const real = line!
			.replace("<ITEM-ID>", ITEM)
			.replace("<papel>", w.names.role)
			.replace("<executor>", EXECUTOR)
			.replace("<revisão>", revision(w));
		expect(real).not.toContain("<");
		expect(answer(await letraLine(w.root, real))).toMatchObject({
			outcome: "accepted",
			reasonCode: "GATE_CHECKS_PASSED",
		});
	}, 120_000);

	it("the workflow example in the changelog is a valid gate", async () => {
		const { gateCommandsErrors, readGateCommands } = await import("./definition.js");
		const changelog = readFileSync(join(SRC, "..", "CHANGELOG.md"), "utf8");
		const gate = JSON.parse(
			/```json\s*(\{[^`]*"check_type": "commands"[^`]*\})\s*```/.exec(changelog)![1]!,
		);
		expect(gateCommandsErrors(gate)).toEqual([]);
		expect(readGateCommands(gate).length).toBeGreaterThan(0);
	});
});
