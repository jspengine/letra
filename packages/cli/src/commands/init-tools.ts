import { existsSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER_ARTIFACTS, ADAPTER_REGISTRY, supportedAdapterTools } from "../adapters/registry.js";
import { type AgentEnv, detectAgentRuntime } from "../identity/agent-runtime.js";

/**
 * ITEM-100 (spec init-conduzivel-por-agente): which AI tools `letra init` sets up.
 *
 * The answer comes from what the person said (`--tool`, `--no-adapters`, the
 * wizard) and, when they said nothing, from what is already true: the agent the
 * command is running in, then the tools already present in the project, then
 * none. It never falls back to "every tool".
 */

export const PROJECT_TYPES = ["web-app", "cli", "library", "mobile"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

/** The adapter ids `--tool` accepts. */
export const ADAPTER_IDS: readonly string[] = Object.keys(ADAPTER_REGISTRY);

export interface InitFlags {
	/** `--tool a,b`. */
	tool?: string;
	/** Commander's `--no-adapters` is `adapters: false`. */
	adapters?: boolean;
	/** `--type`. */
	type?: string;
}

export interface ValidInitFlags {
	/** Tools named with `--tool`, in order, without repeats. */
	tools?: string[];
	noAdapters: boolean;
	projectType?: ProjectType;
}

export type InitFlagCheck = ({ ok: true } & ValidInitFlags) | { ok: false; message: string };

/** Splits `a,b` into adapter ids; an unknown id is an error that lists the valid ones. */
export function parseToolList(value: string): { ok: true; tools: string[] } | { ok: false; message: string } {
	const ids = value
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean);
	if (ids.length === 0) {
		return { ok: false, message: `--tool pede ao menos uma ferramenta. Ferramentas válidas: ${ADAPTER_IDS.join(", ")}.` };
	}
	const unknown = ids.filter((id) => !ADAPTER_IDS.includes(id));
	if (unknown.length > 0) {
		return {
			ok: false,
			message: `Ferramenta desconhecida: ${unknown.map((id) => `"${id}"`).join(", ")}. Ferramentas válidas: ${ADAPTER_IDS.join(", ")}.`,
		};
	}
	return { ok: true, tools: [...new Set(ids)] };
}

/** Checks the flags before anything is written. */
export function checkInitFlags(flags: InitFlags): InitFlagCheck {
	const noAdapters = flags.adapters === false;
	if (noAdapters && flags.tool !== undefined) {
		return { ok: false, message: "--no-adapters não combina com --tool: escolha um dos dois." };
	}
	let tools: string[] | undefined;
	if (flags.tool !== undefined) {
		const parsed = parseToolList(flags.tool);
		if (!parsed.ok) return parsed;
		tools = parsed.tools;
	}
	let projectType: ProjectType | undefined;
	if (flags.type !== undefined) {
		if (!(PROJECT_TYPES as readonly string[]).includes(flags.type)) {
			return { ok: false, message: `Tipo de projeto inválido: "${flags.type}". Tipos válidos: ${PROJECT_TYPES.join(", ")}.` };
		}
		projectType = flags.type as ProjectType;
	}
	return { ok: true, tools, noAdapters, projectType };
}

export type ToolSource = "flag" | "no-adapters" | "agent" | "project" | "none";

export interface ResolvedTools {
	tools: string[];
	source: ToolSource;
}

/** The tools whose marker files already exist in the project. */
export function detectProjectTools(root: string): string[] {
	return Object.values(ADAPTER_REGISTRY)
		.filter((adapter) => adapter.detectionPaths.some((path) => existsSync(join(root, path))))
		.map((adapter) => adapter.id);
}

/**
 * What to set up when nothing was asked, in this order: the agent running the
 * command (if it has an adapter), the tools already in the project, none.
 */
export function defaultTools(root: string, env: AgentEnv = process.env): ResolvedTools {
	const runtime = detectAgentRuntime(env);
	if (runtime && ADAPTER_IDS.includes(runtime)) return { tools: [runtime], source: "agent" };
	const present = detectProjectTools(root);
	if (present.length > 0) return { tools: present, source: "project" };
	return { tools: [], source: "none" };
}

export function resolveInitTools(root: string, flags: ValidInitFlags, env: AgentEnv = process.env): ResolvedTools {
	if (flags.noAdapters) return { tools: [], source: "no-adapters" };
	if (flags.tools && flags.tools.length > 0) return { tools: flags.tools, source: "flag" };
	return defaultTools(root, env);
}

/** Project files each chosen tool owns, by the adapter registry. */
export function filesForTool(tool: string): string[] {
	const adapter = ADAPTER_REGISTRY[tool as keyof typeof ADAPTER_REGISTRY];
	if (!adapter) return [];
	const files: string[] = adapter.artifactIds.map((id) => ADAPTER_ARTIFACTS[id as keyof typeof ADAPTER_ARTIFACTS].path);
	// Claude Code also gets the session and guard hooks (ITEM-95).
	if (tool === "claude-code") files.push(".claude/settings.local.json");
	return files;
}

/** Every project file `init` can create for an adapter; used to undo a failed init. */
export function allAdapterFiles(): string[] {
	return [...new Set(ADAPTER_IDS.flatMap((tool) => filesForTool(tool)))];
}

export function toolLabel(tool: string): string {
	return supportedAdapterTools().find((adapter) => adapter.id === tool)?.label ?? tool;
}

export const SOURCE_NOTE: Record<ToolSource, string> = {
	flag: "escolhidas com --tool",
	"no-adapters": "nenhuma (--no-adapters)",
	agent: "o agente em que o init está rodando",
	project: "já presentes no projeto",
	none: "nenhum agente nem ferramenta detectados no projeto",
};
