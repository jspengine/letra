import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import directionCommand from "../commands/direction.js";
import doctorCommand from "../commands/doctor.js";
import flowCommand from "../commands/flow.js";
import operationCommand from "../commands/operation.js";
import resumeCommand from "../commands/resume.js";
import {
	ONBOARD_SKILL_NAME,
	letraCommandsIn,
	onboardSkillBody,
	renderOnboardCursorCommand,
	renderOnboardSkillMd,
} from "./skill-onboard.js";

// ITEM-106 (spec skill-letra-onboard-v0): one body, three formats.

/** The CLI as `letra` builds it, for the commands that are factories; the inline ones are checked in index.ts. */
function cli(): Command {
	const program = new Command();
	for (const command of [
		flowCommand(),
		directionCommand(),
		resumeCommand(),
		doctorCommand(),
		operationCommand(),
	])
		program.addCommand(command);
	return program;
}

const INLINE_TOP_LEVEL = ["spec", "lint", "init", "sync"];

/** The command a `letra ...` line names: its path of subcommands, then its options. */
function parse(line: string): { path: string[]; options: string[] } {
	const tokens = line.split(/\s+/).slice(1);
	const path: string[] = [];
	const options: string[] = [];
	for (const token of tokens) {
		if (token.startsWith("--")) options.push(token);
		else if (options.length === 0 && /^[a-z][a-z-]*$/.test(token)) path.push(token);
	}
	return { path, options };
}

function resolve(program: Command, path: string[]): Command | undefined {
	let current: Command | undefined = program;
	for (const name of path) {
		const next: Command | undefined = current?.commands.find(
			(command) => command.name() === name,
		);
		if (!next) break;
		current = next;
	}
	return current;
}

describe("the letra-onboard skill body (ITEM-106)", () => {
	const body = onboardSkillBody();

	it("AC1: covers the six phases, each with the Letra commands it uses", () => {
		for (const phase of ["Fase 1", "Fase 2", "Fase 3", "Fase 4", "Fase 5", "Fase 6"])
			expect(body).toContain(phase);
		const sections = body.split(/^## /m).filter((section) => section.startsWith("Fase"));
		expect(sections).toHaveLength(6);
		for (const section of sections.filter(
			(s) => !s.startsWith("Fase 3") && !s.startsWith("Fase 2"),
		)) {
			expect(letraCommandsIn(section).length, section.split("\n")[0]).toBeGreaterThan(0);
		}
		expect(body).toContain("context.md");
		expect(body).toContain("constitution.md");
		expect(body).toContain("glossary.md");
	});

	it("AC2: every letra command the body names exists in the CLI, with the options it uses", () => {
		const program = cli();
		const indexSource = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
		const commands = letraCommandsIn(body);
		expect(commands.length).toBeGreaterThan(8);
		for (const line of commands) {
			const { path, options } = parse(line);
			const [top] = path;
			if (top && INLINE_TOP_LEVEL.includes(top)) {
				expect(indexSource, line).toMatch(new RegExp(`command\\("${top}[ "\\[]`));
				continue;
			}
			const command = resolve(program, path);
			expect(command && command !== program, `unknown command: ${line}`).toBe(true);
			const known = new Set(
				(command?.options ?? []).flatMap((option) => [option.long, option.short]),
			);
			for (const option of options)
				expect(
					known.has(option),
					`${line}: ${option} is not an option of ${path.join(" ")}`,
				).toBe(true);
		}
	});

	it("AC3: at most 150 lines, and nothing copied from the AGENTS.md bootstrap", () => {
		expect(body.split("\n").length).toBeLessThanOrEqual(150);
		const bootstrap = readFileSync(
			join(__dirname, "..", "..", "..", "..", "AGENTS.md"),
			"utf8",
		);
		const paragraphs = body
			.split(/\n\s*\n/)
			.map((paragraph) => paragraph.trim())
			.filter((paragraph) => paragraph.length > 60);
		for (const paragraph of paragraphs)
			expect(bootstrap, paragraph.slice(0, 50)).not.toContain(paragraph);
	});

	it("AC5: the publication is handed to the human, never run by the agent", () => {
		expect(body).toContain("--preview");
		expect(body).toContain("rode no seu terminal, fora do agente");
		expect(body).toMatch(/Nunca publique|publicar é só do humano/i);
		// The only publish commands the body gives are previews or the ones it hands over.
		for (const command of letraCommandsIn(body).filter((line) => /workflow publish/.test(line)))
			expect(command, command).toContain("--preview");
		expect(body).not.toMatch(
			/(execute|rode|use) `letra flow workflow publish(-initial)?( <id>)?`/i,
		);
	});

	it("AC6: names no feature exclusive to one tool", () => {
		for (const exclusive of [
			/\.cursor\//i,
			/\.claude\//i,
			/\.github\//i,
			/copilot/i,
			/slash command/i,
			/@workspace/i,
			/\bhooks?\b/i,
			/subagent/i,
		]) {
			expect(body, String(exclusive)).not.toMatch(exclusive);
		}
	});
});

describe("the three formats come from the same body (AC4)", () => {
	const body = onboardSkillBody();

	it("SKILL.md has valid frontmatter (name, description) and then the body", () => {
		const skill = renderOnboardSkillMd();
		const match = /^---\nname: (.+)\ndescription: (.+)\n---\n\n/.exec(skill);
		expect(match?.[1]).toBe(ONBOARD_SKILL_NAME);
		expect((match?.[2] ?? "").length).toBeGreaterThan(40);
		expect((match?.[2] ?? "").length).toBeLessThanOrEqual(1024);
		expect(skill.slice(match?.[0].length)).toBe(body);
	});

	it("the Cursor command is the body with no frontmatter", () => {
		const command = renderOnboardCursorCommand();
		expect(command.startsWith("---")).toBe(false);
		expect(command).toBe(body);
	});
});
