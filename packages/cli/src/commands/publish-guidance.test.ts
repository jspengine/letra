import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-102 (spec publicacao-que-ensina): publishing teaches the agent what to hand over.

const AGENT_VARIABLES = ["AI_AGENT", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CURSOR_AGENT"];

describe("publication guidance (ITEM-102)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let output: string[];
	let previousExitCode: typeof process.exitCode;
	let previousCwd: string;

	async function modules() {
		vi.resetModules();
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		const presence = await import("../identity/presence.js");
		const versions = await import("../workflow-versions/service.js");
		const flow = (await import("./flow.js")).default;
		const { init } = await import("./init.js");
		return { presence, versions, flow, init };
	}

	/** A workspace with one published workflow and a draft ahead of it, ready to publish. */
	async function workspaceWithDraft() {
		const m = await modules();
		const dir = join(tmpRoot, "proj");
		mkdirSync(dir, { recursive: true });
		m.presence.setHumanPresenceConfirmerForTests(async () => null);
		await m.init(dir, { yes: true, tool: "cursor" });
		process.chdir(dir);
		const workspaceDir = (await import("../test/workspace-of-folder.js")).workspaceDirOfFolder(dir);
		const workflowId = m.versions.listWorkflowDefinitions(workspaceDir)[0]?.id ?? "";
		const draft = m.versions.createWorkflowDraft(workspaceDir, workflowId, "human:local:test");
		output.length = 0;
		return { ...m, dir, workspaceDir, workflowId, draft };
	}

	async function run(m: Awaited<ReturnType<typeof workspaceWithDraft>>, args: string[]) {
		output.length = 0;
		process.exitCode = undefined;
		await m.flow().parseAsync(["workflow", ...args], { from: "user" });
		return output.join("\n");
	}

	function refusalIn(text: string) {
		const start = text.indexOf("{");
		return JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
	}

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "letra-publicacao-"));
		useWorkspaceFixture(tmpRoot);
		homeDir = join(tmpRoot, "home");
		output = [];
		previousExitCode = process.exitCode;
		previousCwd = process.cwd();
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		for (const variable of AGENT_VARIABLES) vi.stubEnv(variable, "");
	});

	afterEach(() => {
		process.chdir(previousCwd);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		process.exitCode = previousExitCode;
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	describe("AC1/AC4: a structured refusal that hands the commands to the human", () => {
		it.each(["NO_INTERACTIVE_TERMINAL", "NOT_CONFIRMED"] as const)("publish by a human who is refused (%s)", async (cause) => {
			const m = await workspaceWithDraft();
			m.presence.setHumanPresenceConfirmerForTests(async () => cause);
			const text = await run(m, ["publish", m.workflowId, "--revision", String(m.draft.revision), "--reason", "Motivo"]);
			const refusal = refusalIn(text);
			expect(refusal).toMatchObject({ outcome: "rejected", reasonCode: cause, humanRequired: true });
			expect(refusal.nextCommand).toBe(`letra flow workflow publish ${m.workflowId} --revision ${m.draft.revision} --reason "Motivo"`);
			expect(refusal.reason).toContain("entregue os comandos abaixo ao humano");
			expect(refusal.reason).not.toMatch(/tente novamente|repita/i);
			expect(process.exitCode).toBe(1);
			expect(m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId)).toHaveLength(1);
		});

		it("publish by an agent says AGENT_RUNTIME and never asks for confirmation", async () => {
			const m = await workspaceWithDraft();
			const confirmer = vi.fn(async () => null);
			m.presence.setHumanPresenceConfirmerForTests(confirmer);
			vi.stubEnv("CLAUDECODE", "1");
			const text = await run(m, ["publish", m.workflowId, "--revision", String(m.draft.revision), "--reason", "Motivo"]);
			expect(refusalIn(text)).toMatchObject({ outcome: "rejected", reasonCode: "AGENT_RUNTIME", humanRequired: true });
			expect(confirmer).not.toHaveBeenCalled();
			expect(m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId)).toHaveLength(1);
		});

		it("rollback is refused the same way, for an agent and for a refused human", async () => {
			const m = await workspaceWithDraft();
			vi.stubEnv("CURSOR_AGENT", "1");
			let refusal = refusalIn(await run(m, ["rollback", m.workflowId, "--version", "1", "--reason", "Voltar"]));
			expect(refusal).toMatchObject({ reasonCode: "AGENT_RUNTIME", humanRequired: true, nextCommand: `letra flow workflow rollback ${m.workflowId} --version 1 --reason "Voltar"` });
			vi.stubEnv("CURSOR_AGENT", "");
			m.presence.setHumanPresenceConfirmerForTests(async () => "NOT_CONFIRMED");
			refusal = refusalIn(await run(m, ["rollback", m.workflowId, "--version", "1", "--reason", "Voltar"]));
			expect(refusal.reasonCode).toBe("NOT_CONFIRMED");
			expect(process.exitCode).toBe(1);
		});

		it("publish-initial is refused for an agent and for a refused human", async () => {
			const m = await modules();
			const dir = join(tmpRoot, "initial");
			mkdirSync(dir, { recursive: true });
			m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
			await m.init(dir, { yes: true, tool: "cursor" });
			process.chdir(dir);
			const workspaceDir = (await import("../test/workspace-of-folder.js")).workspaceDirOfFolder(dir);
			expect(m.versions.listWorkflowDefinitions(workspaceDir).some((d) => d.activeVersionId)).toBe(false);

			let text = await run({ ...m, flow: m.flow } as never, ["publish-initial"]);
			expect(refusalIn(text)).toMatchObject({ reasonCode: "NO_INTERACTIVE_TERMINAL", humanRequired: true, nextCommand: "letra flow workflow publish-initial" });
			vi.stubEnv("CLAUDECODE", "1");
			text = await run({ ...m, flow: m.flow } as never, ["publish-initial"]);
			expect(refusalIn(text)).toMatchObject({ reasonCode: "AGENT_RUNTIME" });
			expect(m.versions.listWorkflowDefinitions(workspaceDir).some((d) => d.activeVersionId)).toBe(false);
		});
	});

	describe("AC2: --preview shows what is signed and writes nothing", () => {
		it("works under an agent actor, lists the stages and the hash, and the hash is the published one", async () => {
			const m = await workspaceWithDraft();
			vi.stubEnv("CLAUDECODE", "1");
			const before = JSON.stringify(m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId));
			const text = await run(m, ["publish", m.workflowId, "--preview", "--reason", "Motivo"]);
			expect(process.exitCode).toBeUndefined();
			expect(text).toContain("Prévia da publicação");
			for (const stage of (m.draft.content.stages ?? []) as Array<{ id: string }>) expect(text).toContain(stage.id);
			expect(text).toMatch(/gate:/);
			expect(text).toMatch(/executor:/);
			expect(text).toContain(`letra flow workflow publish ${m.workflowId} --revision ${m.draft.revision} --reason "Motivo"`);
			const hash = /hash do conteúdo: (\S+)/.exec(text)?.[1];
			expect(JSON.stringify(m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId))).toBe(before);

			vi.stubEnv("CLAUDECODE", "");
			m.presence.setHumanPresenceConfirmerForTests(async () => null);
			await run(m, ["publish", m.workflowId, "--revision", String(m.draft.revision), "--reason", "Motivo"]);
			const published = m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId).at(-1);
			expect(published?.contentHash).toBe(hash);
		});

		it("publish-initial --preview shows the template flow without signing", async () => {
			const m = await modules();
			const dir = join(tmpRoot, "initial-preview");
			mkdirSync(dir, { recursive: true });
			m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
			await m.init(dir, { yes: true, tool: "cursor" });
			process.chdir(dir);
			vi.stubEnv("CURSOR_AGENT", "1");
			const confirmer = vi.fn(async () => null);
			m.presence.setHumanPresenceConfirmerForTests(confirmer);
			const text = await run({ ...m, flow: m.flow } as never, ["publish-initial", "--preview"]);
			expect(text).toContain("Prévia da publicação");
			expect(text).toContain("letra flow workflow publish-initial");
			expect(confirmer).not.toHaveBeenCalled();
			expect(process.exitCode).toBeUndefined();
		});
	});

	describe("AC3: the init summary teaches the next step", () => {
		it("lists --preview, the publication and the hand-over sentence when nothing was published", async () => {
			const m = await modules();
			m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
			const dir = join(tmpRoot, "summary");
			mkdirSync(dir, { recursive: true });
			await m.init(dir, { yes: true, tool: "cursor" });
			const text = output.join("\n");
			expect(text).toContain("letra flow workflow publish-initial --preview");
			expect(text).toContain("letra flow workflow publish-initial");
			expect(text).toContain("rode no seu terminal, fora do agente");
		});
	});

	describe("AC5/AC6: the three tools and the happy path", () => {
		it.each([["claude-code", "CLAUDECODE"], ["cursor", "CURSOR_AGENT"], ["vscode (no marker)", ""]])("%s is refused with the right cause", async (_tool, variable) => {
			const m = await workspaceWithDraft();
			if (variable) {
				vi.stubEnv(variable, "1");
			} else {
				m.presence.setHumanPresenceConfirmerForTests(async () => "NO_INTERACTIVE_TERMINAL");
			}
			const refusal = refusalIn(await run(m, ["publish", m.workflowId, "--revision", String(m.draft.revision), "--reason", "Motivo"]));
			expect(refusal.reasonCode).toBe(variable ? "AGENT_RUNTIME" : "NO_INTERACTIVE_TERMINAL");
			expect(refusal.humanRequired).toBe(true);
			expect(refusal.reason).toContain("entregue os comandos abaixo ao humano");
		});

		it("a confirmed human still publishes", async () => {
			const m = await workspaceWithDraft();
			m.presence.setHumanPresenceConfirmerForTests(async () => null);
			await run(m, ["publish", m.workflowId, "--revision", String(m.draft.revision), "--reason", "Motivo"]);
			expect(process.exitCode).toBeUndefined();
			expect(m.versions.listWorkflowVersions(m.workspaceDir, m.workflowId)).toHaveLength(2);
		});
	});
});
