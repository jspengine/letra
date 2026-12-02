/**
 * ITEM-107 (spec instalar-skill-onboard): puts the `letra-onboard` skill where
 * each tool reads it, without overwriting what the person edited.
 *
 * A file Letra wrote ends with a marker holding the hash of everything before
 * it. Unedited, the hash still matches and the file may be rewritten (this is
 * how an update reaches it); edited, it does not, and the install refuses
 * unless `--force` says otherwise.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renderOnboardCursorCommand, renderOnboardSkillMd } from "./skill-onboard.js";

/** The tools the skill is installed for. OpenCode is out until its adapter returns (ITEM-110). */
export const SKILL_TOOLS = ["claude-code", "cursor", "vscode"] as const;
export type SkillTool = (typeof SKILL_TOOLS)[number];

const DESTINATION: Record<SkillTool, string> = {
	"claude-code": ".claude/skills/letra-onboard/SKILL.md",
	vscode: ".github/skills/letra-onboard/SKILL.md",
	cursor: ".cursor/commands/letra-onboard.md",
};

const MARKER = /\n<!-- letra-generated: sha256:([a-f0-9]{64}) -->\n$/;

export function isSkillTool(value: string): value is SkillTool {
	return (SKILL_TOOLS as readonly string[]).includes(value);
}

/** Where the skill goes for a tool, relative to the project root. */
export function skillDestination(tool: SkillTool): string {
	return DESTINATION[tool];
}

function contentFor(tool: SkillTool): string {
	return tool === "cursor" ? renderOnboardCursorCommand() : renderOnboardSkillMd();
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The file as Letra writes it: the content, then the marker with its hash. */
export function withMarker(content: string): string {
	return `${content}\n<!-- letra-generated: sha256:${sha256(content)} -->\n`;
}

/** True when the file still holds exactly what Letra wrote. */
export function isUntouchedGeneratedFile(text: string): boolean {
	const match = MARKER.exec(text);
	return match !== null && sha256(text.slice(0, match.index)) === match[1];
}

export type InstallState = "written" | "unchanged" | "updated" | "edited";

export interface InstallResult {
	tool: SkillTool;
	path: string;
	state: InstallState;
}

export interface InstallOutcome {
	results: InstallResult[];
	/** Ids that are not a supported tool; when any, nothing was written. */
	invalid: string[];
}

/** Splits `a,b` into ids, in order and without repeats. */
export function parseSkillTools(value: string): string[] {
	return [
		...new Set(
			value
				.split(",")
				.map((id) => id.trim())
				.filter(Boolean),
		),
	];
}

/**
 * Installs the skill for each tool under `root`. An unknown tool stops the whole
 * call before any file is written.
 */
export function installOnboardSkill(
	root: string,
	toolIds: readonly string[],
	options: { force?: boolean } = {},
): InstallOutcome {
	const invalid = toolIds.filter((id) => !isSkillTool(id));
	if (invalid.length > 0 || toolIds.length === 0) return { results: [], invalid };
	const results: InstallResult[] = [];
	for (const id of toolIds) {
		const tool = id as SkillTool;
		const path = skillDestination(tool);
		const absolute = join(root, path);
		const next = withMarker(contentFor(tool));
		if (!existsSync(absolute)) {
			mkdirSync(dirname(absolute), { recursive: true });
			writeFileSync(absolute, next, "utf8");
			results.push({ tool, path, state: "written" });
			continue;
		}
		const current = readFileSync(absolute, "utf8");
		if (current === next) {
			results.push({ tool, path, state: "unchanged" });
		} else if (options.force || isUntouchedGeneratedFile(current)) {
			writeFileSync(absolute, next, "utf8");
			results.push({ tool, path, state: "updated" });
		} else {
			results.push({ tool, path, state: "edited" });
		}
	}
	return { results, invalid };
}

/** The command that installs the skill for the supported tools among `tools`, or null when none is supported. */
export function installSkillCommandFor(tools: readonly string[]): string | null {
	const supported = tools.filter(isSkillTool);
	return supported.length > 0 ? `letra onboard --install-skill ${supported.join(",")}` : null;
}
