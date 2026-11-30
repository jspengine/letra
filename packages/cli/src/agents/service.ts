import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentIdentity, AgentRegistry, Workflow, ExternalProtocolActor, ExternalProtocolExecutor } from "@letra/types";
import { getLetraDir, resolveWorkspaceRoot } from "../workspace/resolver.js";
import { resolveActiveFlow } from "../flow-definition/resolve.js";
import { bindingsChanged, normalizeRuntimeBindings } from "./runtime-binding.js";

const DEFAULTS: Record<string, Omit<AgentIdentity, "id" | "role">> = {
	analyst: { displayName: "Analista", bio: "Analisa contexto e define direção.", avatar: { type: "emoji", value: "🔎" }, color: "oklch(0.72 0.14 220)", skills: [{ id: "analysis", label: "Análise", level: "expert", category: "process" }], status: "offline", stageBindings: [], adapterHints: {} },
	implementer: { displayName: "Implementador", bio: "Transforma especificações em código.", avatar: { type: "emoji", value: "🛠️" }, color: "oklch(0.72 0.16 150)", skills: [{ id: "coding", label: "Implementação", level: "expert", category: "engineering" }], status: "offline", stageBindings: [], adapterHints: {} },
	reviewer: { displayName: "Revisor", bio: "Confronta código, spec e evidências.", avatar: { type: "emoji", value: "🔍" }, color: "oklch(0.75 0.15 80)", skills: [{ id: "review", label: "Code review", level: "expert", category: "quality" }], status: "offline", stageBindings: [], adapterHints: {} },
	security: { displayName: "Segurança", bio: "Avalia riscos e controles.", avatar: { type: "emoji", value: "🛡️" }, color: "oklch(0.68 0.18 25)", skills: [{ id: "security", label: "Segurança", level: "advanced", category: "quality" }], status: "offline", stageBindings: [], adapterHints: {} },
};

/**
 * ITEM-73: the stages a role works in, as the workflow declares them, never as a
 * name in this file. The published definition is the source; the stages of
 * `workflow.json` (their `allow`) are the fallback for a workspace with none.
 */
export function stageIdsForRole(role: string, workflow: Workflow | undefined, flow: ReturnType<typeof resolveActiveFlow>["flow"] | null | undefined): string[] {
	if (flow) return flow.stages.filter((stage) => stage.agents?.includes(role) || stage.roleIds?.includes(role)).map((stage) => stage.id);
	return (workflow?.stages ?? []).filter((stage) => (stage.allow ?? []).includes(role)).map((stage) => stage.id);
}

/** The bindings the default personas shipped with, by the stage names of the old template. */
const FACTORY_BINDINGS: Readonly<Record<string, readonly string[]>> = { analyst: ["design"], implementer: ["code"], reviewer: ["review"], security: ["review"] };

/** A default persona whose bindings are still the factory ones: nobody customized them, so they follow the workflow. */
function followsWorkflow(agent: AgentIdentity): boolean {
	const factory = FACTORY_BINDINGS[agent.id];
	return !!factory && agent.id === agent.role && agent.stageBindings.length === factory.length && agent.stageBindings.every((id, index) => id === factory[index]);
}

function activeFlowOf(root: string): ReturnType<typeof resolveActiveFlow>["flow"] | null {
	try { return resolveActiveFlow(resolveWorkspaceRoot(root).workspaceRoot).flow ?? null; } catch { return null; }
}
function pathFor(root: string): string { return join(getLetraDir(root), "agents.json"); }
function assertAgent(agent: AgentIdentity): AgentIdentity {
	if (!agent || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agent.id)) throw new Error("Agent id inválido");
	if (!agent.displayName?.trim() || !agent.role?.trim()) throw new Error("displayName e role são obrigatórios");
	if (!agent.avatar || !["emoji", "initials", "image"].includes(agent.avatar.type) || !agent.avatar.value?.trim()) throw new Error("avatar inválido");
	if (typeof agent.color !== "string" || !agent.color.trim()) throw new Error("color deve ser preenchida");
	if (!["online", "offline", "busy"].includes(agent.status)) throw new Error("status inválido");
	if (!Array.isArray(agent.skills) || agent.skills.some((s) => !s.id || !s.label || !["beginner", "intermediate", "advanced", "expert"].includes(s.level))) throw new Error("skills inválidas");
	if (!Array.isArray(agent.stageBindings) || (agent.adapterHints && typeof agent.adapterHints !== "object")) throw new Error("stageBindings ou adapterHints inválidos");
	return agent;
}
function defaults(workflow: Workflow, flow?: ReturnType<typeof resolveActiveFlow>["flow"] | null): AgentIdentity[] {
	const roles = new Set(workflow.stages.flatMap((s) => s.allow ?? []));
	return [...roles].map((role) => ({
		id: role,
		role,
		...(DEFAULTS[role] ?? { displayName: role, bio: "Agente do harness.", avatar: { type: "initials" as const, value: role.slice(0, 2).toUpperCase() }, color: "oklch(0.7 0.12 280)", skills: [], status: "offline" as const, stageBindings: [], adapterHints: {} }),
		// ITEM-73: where a persona works is what the workflow says about its role.
		stageBindings: stageIdsForRole(role, workflow, flow),
	}));
}
export function defaultAgentIdentities(workflow: Workflow): AgentIdentity[] { return defaults(workflow); }
export function loadAgents(root: string, workflow?: Workflow): AgentRegistry {
	const file = pathFor(root);
	if (existsSync(file)) {
		try { const parsed = JSON.parse(readFileSync(file, "utf8")) as AgentRegistry; if (parsed?.version === "1" && Array.isArray(parsed.agents)) { const valid = parsed.agents.filter((a) => { try { assertAgent(a); return true; } catch { return false; } }); const known = new Set(valid.map((a) => a.role)); const flow = activeFlowOf(root); const followed = valid.map((a) => (followsWorkflow(a) ? { ...a, stageBindings: stageIdsForRole(a.role, workflow, flow) } : a)); const merged = workflow ? [...followed, ...defaults(workflow, flow).filter((a) => !known.has(a.role))] : followed; const registry = { ...parsed, agents: merged }; if (merged.length !== parsed.agents.length) saveAgents(root, registry); return registry; } } catch { /* migrate below */ }
	}
	const registry: AgentRegistry = { version: "1", updatedAt: new Date().toISOString(), agents: workflow ? defaults(workflow, activeFlowOf(root)) : [] };
	if (workflow) saveAgents(root, registry);
	return registry;
}
export function saveAgents(root: string, registry: AgentRegistry): void { const file = pathFor(root); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ ...registry, version: "1", updatedAt: new Date().toISOString() }, null, 2) + "\n"); }
export function listAgents(root: string, workflow?: Workflow): AgentIdentity[] { return loadAgents(root, workflow).agents; }

/**
 * Materializes the versioned runtime contract once per registry migration.
 * Runtime presence remains a projection and is intentionally not persisted.
 */
export function loadRuntimeAgentRegistry(root: string, workflow?: Workflow): AgentRegistry {
	const resolved = resolveWorkspaceRoot(root).workspaceRoot;
	const active = workflow ?? resolveActiveFlow(resolved).workflow ?? undefined;
	const registry = loadAgents(resolved, active);
	if (!active) return registry;
	const manifest = resolveActiveFlow(resolved).harness;
	const runtimeBindings = normalizeRuntimeBindings(registry, active, manifest);
	if (bindingsChanged(registry, runtimeBindings)) {
		const next = { ...registry, runtimeBindings };
		saveAgents(resolved, next);
		return next;
	}
	return { ...registry, runtimeBindings };
}
export function createAgent(root: string, agent: AgentIdentity, workflow?: Workflow): AgentIdentity { const r = loadAgents(root, workflow); assertAgent(agent); if (r.agents.some((a) => a.id === agent.id)) throw new Error(`Agent ${agent.id} already exists`); r.agents.push(agent); saveAgents(root, r); return agent; }
export function updateAgent(root: string, id: string, patch: Partial<AgentIdentity>, workflow?: Workflow): AgentIdentity { const r = loadAgents(root, workflow); const i = r.agents.findIndex((a) => a.id === id); if (i < 0) throw new Error(`Agent ${id} not found`); const { status: _runtimeOnlyStatus, ...identityPatch } = patch; const next = assertAgent({ ...r.agents[i], ...identityPatch, avatar: identityPatch.avatar ?? r.agents[i].avatar, skills: identityPatch.skills ?? r.agents[i].skills, stageBindings: identityPatch.stageBindings ?? r.agents[i].stageBindings, adapterHints: identityPatch.adapterHints ?? r.agents[i].adapterHints, id }); r.agents[i] = next; saveAgents(root, r); return next; }
export function deleteAgent(root: string, id: string, workflow?: Workflow): void { const r = loadAgents(root, workflow); if (!r.agents.some((a) => a.id === id)) throw new Error(`Agent ${id} not found`); if (workflow?.items.some((item) => item.claimedBy === id)) throw new Error(`Agent ${id} possui claims ativos`); r.agents = r.agents.filter((a) => a.id !== id); saveAgents(root, r); }
export function agentsFor(root?: string, workflow?: Workflow): AgentIdentity[] { const resolved = resolveWorkspaceRoot(root); return listAgents(resolved.workspaceRoot, workflow); }
/** Canonical identity ↔ protocol mapping used by adapters and claims. */
export function protocolIdentity(agent: AgentIdentity, toolId: string, toolVersion = "unknown"): { actor: ExternalProtocolActor; executor: ExternalProtocolExecutor } {
	return { actor: { agentId: agent.id, displayName: agent.displayName, toolId, toolVersion }, executor: { id: toolId, capabilities: agent.skills.map((s) => s.id), status: agent.status, transport: "cli" } };
}
