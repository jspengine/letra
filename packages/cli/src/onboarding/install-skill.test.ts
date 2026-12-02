import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import onboardCommand from "../commands/onboard.js";
import {
	SKILL_TOOLS,
	installOnboardSkill,
	installSkillCommandFor,
	skillDestination,
	withMarker,
} from "./install-skill.js";
import { renderOnboardCursorCommand, renderOnboardSkillMd } from "./skill-onboard.js";

// ITEM-107 (spec instalar-skill-onboard): the skill reaches each tool without overwriting edits.

describe("installing the letra-onboard skill (ITEM-107)", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "letra-install-skill-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
		rmSync(root, { recursive: true, force: true });
	});
	const read = (path: string) => readFileSync(join(root, path), "utf8");

	it("AC1: each tool gets the file in its own path, with the content of ITEM-106 in the right format", () => {
		installOnboardSkill(root, [...SKILL_TOOLS]);
		expect(skillDestination("claude-code")).toBe(".claude/skills/letra-onboard/SKILL.md");
		expect(skillDestination("vscode")).toBe(".github/skills/letra-onboard/SKILL.md");
		expect(skillDestination("cursor")).toBe(".cursor/commands/letra-onboard.md");
		expect(read(".claude/skills/letra-onboard/SKILL.md")).toBe(
			withMarker(renderOnboardSkillMd()),
		);
		expect(read(".github/skills/letra-onboard/SKILL.md")).toBe(
			withMarker(renderOnboardSkillMd()),
		);
		expect(
			read(".claude/skills/letra-onboard/SKILL.md").startsWith("---\nname: letra-onboard\n"),
		).toBe(true);
		const cursor = read(".cursor/commands/letra-onboard.md");
		expect(cursor).toBe(withMarker(renderOnboardCursorCommand()));
		expect(cursor.startsWith("---")).toBe(false);
	});

	it("AC2: several tools install in one run", () => {
		const outcome = installOnboardSkill(root, ["claude-code", "cursor", "vscode"]);
		expect(outcome.results.map((result) => [result.tool, result.state])).toEqual([
			["claude-code", "written"],
			["cursor", "written"],
			["vscode", "written"],
		]);
	});

	it("AC3: running twice changes nothing and complains about nothing", () => {
		installOnboardSkill(root, [...SKILL_TOOLS]);
		const before = SKILL_TOOLS.map((tool) => read(skillDestination(tool)));
		const second = installOnboardSkill(root, [...SKILL_TOOLS]);
		expect(second.results.every((result) => result.state === "unchanged")).toBe(true);
		expect(SKILL_TOOLS.map((tool) => read(skillDestination(tool)))).toEqual(before);
	});

	it("AC3: an older generated copy is refreshed, because the person never touched it", () => {
		const path = join(root, skillDestination("cursor"));
		mkdirSync(join(root, ".cursor", "commands"), { recursive: true });
		writeFileSync(path, withMarker("# versão antiga gerada pelo Letra\n"), "utf8");
		const outcome = installOnboardSkill(root, ["cursor"]);
		expect(outcome.results[0]?.state).toBe("updated");
		expect(read(skillDestination("cursor"))).toBe(withMarker(renderOnboardCursorCommand()));
	});

	it("AC4: an edited file is refused, left alone, and --force rewrites it", () => {
		installOnboardSkill(root, ["vscode"]);
		const path = join(root, skillDestination("vscode"));
		const edited = `${readFileSync(path, "utf8")}\nMinha regra extra.\n`;
		writeFileSync(path, edited, "utf8");
		const refused = installOnboardSkill(root, ["vscode"]);
		expect(refused.results[0]?.state).toBe("edited");
		expect(readFileSync(path, "utf8")).toBe(edited);
		const forced = installOnboardSkill(root, ["vscode"], { force: true });
		expect(forced.results[0]?.state).toBe("updated");
		expect(readFileSync(path, "utf8")).toBe(withMarker(renderOnboardSkillMd()));
	});

	it("AC4: a file with no marker at all (the person's own) is never overwritten without --force", () => {
		mkdirSync(join(root, ".cursor", "commands"), { recursive: true });
		const path = join(root, skillDestination("cursor"));
		writeFileSync(path, "# meu comando\n", "utf8");
		expect(installOnboardSkill(root, ["cursor"]).results[0]?.state).toBe("edited");
		expect(readFileSync(path, "utf8")).toBe("# meu comando\n");
	});

	it("AC5: an unknown tool, opencode included, writes nothing and lists the accepted ones", () => {
		for (const bad of ["opencode", "emacs"]) {
			const outcome = installOnboardSkill(root, ["cursor", bad]);
			expect(outcome.invalid).toEqual([bad]);
			expect(outcome.results).toEqual([]);
			expect(existsSync(join(root, ".cursor"))).toBe(false);
		}
	});
});

describe("the letra onboard command (AC4, AC5)", () => {
	let root: string;
	let previousCwd: string;
	let output: string[];
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "letra-onboard-cmd-"));
		previousCwd = process.cwd();
		process.chdir(root);
		output = [];
		vi.spyOn(console, "log").mockImplementation(
			(...args: unknown[]) => void output.push(args.map(String).join(" ")),
		);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		vi.restoreAllMocks();
		process.exitCode = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	it("installs, then points at --force when the person edited the file", async () => {
		await onboardCommand().parseAsync(["--install-skill", "claude-code,cursor"], {
			from: "user",
		});
		expect(process.exitCode).toBeUndefined();
		expect(existsSync(join(root, ".claude", "skills", "letra-onboard", "SKILL.md"))).toBe(true);
		expect(existsSync(join(root, ".cursor", "commands", "letra-onboard.md"))).toBe(true);
		writeFileSync(join(root, ".cursor", "commands", "letra-onboard.md"), "# meu\n");
		output.length = 0;
		await onboardCommand().parseAsync(["--install-skill", "claude-code,cursor"], {
			from: "user",
		});
		expect(output.join("\n")).toContain("letra onboard --install-skill cursor --force");
		expect(process.exitCode).toBe(1);
	});

	it("an invalid tool fails with the accepted ids", async () => {
		await onboardCommand().parseAsync(["--install-skill", "opencode"], { from: "user" });
		expect(output.join("\n")).toMatch(
			/Ferramenta não suportada: opencode\. Aceitas: claude-code, cursor, vscode\. Nada foi escrito\./,
		);
		expect(process.exitCode).toBe(1);
		expect(existsSync(join(root, ".claude"))).toBe(false);
	});
});

describe("init offers the skill and never installs it (AC6)", () => {
	let tmpRoot: string;
	let homeDir: string;
	let output: string[];

	beforeEach(() => {
		tmpRoot = mkdtempSync(join(tmpdir(), "letra-init-offer-"));
		homeDir = join(tmpRoot, "home");
		output = [];
		vi.spyOn(console, "log").mockImplementation(
			(...args: unknown[]) => void output.push(args.map(String).join(" ")),
		);
		for (const variable of [
			"AI_AGENT",
			"CLAUDECODE",
			"CODEX_SANDBOX",
			"CODEX_SANDBOX_NETWORK_DISABLED",
			"CURSOR_AGENT",
		])
			vi.stubEnv(variable, "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.resetModules();
		vi.doUnmock("node:os");
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("prints the install command for the chosen tools and creates no skill file", async () => {
		vi.resetModules();
		const actualOs = await vi.importActual<typeof import("node:os")>("node:os");
		vi.doMock("node:os", () => ({ ...actualOs, homedir: () => homeDir }));
		(await import("../identity/presence.js")).setHumanPresenceConfirmerForTests(
			async () => null,
		);
		const { init } = await import("../commands/init.js");
		const dir = join(tmpRoot, "proj");
		mkdirSync(dir, { recursive: true });
		await init(dir, { yes: true, tool: "cursor,vscode" });
		expect(output.join("\n")).toContain("letra onboard --install-skill cursor,vscode");
		expect(existsSync(join(dir, ".cursor", "commands", "letra-onboard.md"))).toBe(false);
		expect(existsSync(join(dir, ".github", "skills"))).toBe(false);
	});

	it("offers nothing for a tool without the skill", () => {
		expect(installSkillCommandFor(["windsurf", "opencode"])).toBeNull();
		expect(installSkillCommandFor(["windsurf", "claude-code"])).toBe(
			"letra onboard --install-skill claude-code",
		);
	});
});
