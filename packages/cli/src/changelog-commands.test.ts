/**
 * ITEM-142 R1 (P2-A): the upgrade guide in the CHANGELOG is run by people as written.
 * The 0.16.0 guide shipped `letra --workspace <nome> workspace migrate-state`, and the
 * CLI has no global --workspace: it answered "unknown option". Every `letra` command in
 * the current sections (code blocks and inline code) must name a command that exists and
 * only options that command declares.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import folderCommand from "./commands/folder.js";
import operationCommand from "./commands/operation.js";
import workspaceCommand from "./commands/workspace.js";

const CHANGELOG = join(import.meta.dirname, "..", "CHANGELOG.md");
/** The sections a person upgrading today follows: every 0.16.x and what is not published yet. */
const CURRENT = /^## (Não publicado|0\.16\.\d+)$/;
const NAMES_ONLY = /^### (O que mudou|O que saiu)$/;

/** Commands with no options in the guide, declared in index.ts rather than in a factory. */
const BARE = new Set(["init"]);

function root(): Command {
	return new Command("letra")
		.addCommand(workspaceCommand())
		.addCommand(folderCommand())
		.addCommand(operationCommand());
}

function currentText(): string {
	const lines = readFileSync(CHANGELOG, "utf8").split(/\r?\n/);
	const kept: string[] = [];
	let inside = false;
	for (const line of lines) {
		if (line.startsWith("## ")) inside = CURRENT.test(line);
		// Lists of what changed name commands; they are not steps to run.
		else if (line.startsWith("### ")) inside = inside && !NAMES_ONLY.test(line);
		if (inside) kept.push(line);
	}
	return kept.join("\n");
}

/** `letra ...` commands, with leading VAR=value assignments removed. */
function commands(text: string): string[] {
	const found: string[] = [];
	const candidates = [
		...text.split("\n"),
		...[...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] as string),
	];
	for (const candidate of candidates) {
		const words = candidate.trim().split(/\s+/);
		while (words.length && /^[A-Z_]+=\S*$/.test(words[0] as string)) words.shift();
		if (words[0] === "letra" && words.length > 1) found.push(words.join(" "));
	}
	return [...new Set(found)];
}

/** Why the command would not run as written, or null when it would get past option parsing. */
function problem(line: string): string | null {
	const words = line.split(" ").slice(1);
	let command = root();
	let path = "letra";
	while (words.length) {
		const word = words.shift() as string;
		if (word.startsWith("-")) {
			const name = word.split("=")[0] as string;
			const known = command.options.some(
				(option) => option.long === name || option.short === name,
			);
			if (!known && name !== "--help" && name !== "-h")
				return `${path} não declara a opção ${name}`;
			continue;
		}
		const sub = command.commands.find((candidate) => candidate.name() === word);
		if (sub) {
			command = sub;
			path = `${path} ${word}`;
			continue;
		}
		if (path === "letra") {
			if (BARE.has(word) && !words.some((rest) => rest.startsWith("-"))) return null;
			return `o comando ${word} não é conferido por este teste`;
		}
		// A positional argument (<pasta>, <nome>...) of the command reached so far.
	}
	// folder add/remove declare --workspace as optional but refuse without it (folder.ts).
	if (/^letra folder (add|remove)$/.test(path) && !line.includes(" --workspace "))
		return `${path} recusa sem --workspace <nome>`;
	return null;
}

describe("ITEM-142: the commands in the CHANGELOG run as written", () => {
	it("finds the upgrade commands of the current sections", () => {
		const found = commands(currentText());
		expect(found).toContain("letra workspace migrate-state");
		expect(found).toContain("letra workspace migrate-state --apply");
		expect(found).toContain("letra folder add <pasta> --workspace <nome>");
	});

	it("every command names options its command declares", () => {
		const problems = commands(currentText())
			.map((line) => [line, problem(line)])
			.filter(([, reason]) => reason !== null);
		expect(problems).toEqual([]);
	});

	it("the 0.16.0 commands as shipped are caught", () => {
		expect(problem("letra --workspace <nome> workspace migrate-state")).toBe(
			"letra não declara a opção --workspace",
		);
		expect(problem("letra folder add <pasta>")).toBe(
			"letra folder add recusa sem --workspace <nome>",
		);
		expect(problem("letra workspace migrate-state --bogus")).toBe(
			"letra workspace migrate-state não declara a opção --bogus",
		);
	});
});
