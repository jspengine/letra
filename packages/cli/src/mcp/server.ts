import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { surfacePayload } from "../domain-operations/compact-result.js";
import { join, resolve } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { ResolvedFlowRole } from "@letra/types";
import { leanDirection, staticContent, staticKeyOf } from "../agent-direction/lean.js";
import { answerSince, INVALID_SINCE, invalidSinceMessage, isRevision } from "../agent-direction/since.js";
import { mcpServerInstructions } from "../adapters/agent-instructions.js";
import { KNOWN_EXECUTOR_IDS } from "../identity/executor-ids.js";
import { presentForSession, resolveSessionExecutor } from "../identity/session-executor.js";
import { directionScope } from "../commands/direction.js";
import { resolveDirection } from "../agent-direction/service.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { loadHarnessForWorkflow, resolveActiveFlowFor } from "../flow-definition/resolve.js";
import { getActiveEntries, loadHealthRecord } from "../health-record.js";
import type { Gate, AgentCapability, HarnessManifest } from "../harness/types.js";
import {
	completeAcOperation,
	requestTransitionOperation,
	runValidationOperation,
	claimOperation,
	nextWorkOperation,
	recordExecutionEvent,
	activityOperation,
	submitEvidenceOperation,
	requestHandoffOperation,
	requestPassageOperation,
	requestReworkOperation,
	runSecurityReviewOperation,
	migrateRunWorkflowOperation,
	createItemOperation,
	updateItemOperation,
	activateWorkOperation,
	deleteItemOperation,
	linkItemSpecOperation,
} from "../domain-operations/service.js";
import { logEntry } from "../session-log.js";
import {
	createWorkflowDefinition,
	createWorkflowDraft,
	getActiveWorkflowVersion,
	getWorkflowDraft,
	getWorkflowVersion,
	listWorkflowDefinitions,
	listWorkflowVersions,
	publishWorkflowDraft,
	rollbackWorkflowVersion,
	updateWorkflowDraft,
	validateWorkflowContent,
} from "../workflow-versions/service.js";
import { createWorkspaceBoundary, type WorkspaceBoundary } from "../security/workspace-boundary.js";
import { readSpecCatalog } from "../spec-catalog/service.js";
import { getLetraDir, resolveWorkspaceRoot } from "./../workspace/resolver.js";
import { signLocalOperation } from "../identity/signing.js";
import { assertOperationLevel } from "../identity/guard.js";
import { invalidWorkspaceDiagnostic } from "../workspace/integrity.js";
import {
	UNRESOLVED_WORKSPACE,
	findAmbiguity,
	findWorkspaceByRef,
	listWorkspaceEntries,
	withWorkspace,
	workspaceContextOf,
	type UnresolvedWorkspace,
	type WorkspaceContext,
} from "../workspace/entry.js";
import { selectWorkspaceForProcess, type WorkspaceResolution } from "../workspace/resolver.js";

interface ActiveSpecPayload {
	name: string | null;
	path: string | null;
	content: string | null;
}

function jsonText(value: unknown, executorId?: string | null, workspace?: WorkspaceContext | UnresolvedWorkspace) {
	// ITEM-137: every answer says which workspace it came from and how it was chosen.
	const payload = surfacePayload(value, executorId);
	return {
		// ITEM-92: an operation result is printed compact; `get_direction` has the direction.
		content: [{ type: "text" as const, text: JSON.stringify(workspace ? withWorkspace(payload, workspace) : payload, null, 2) }],
	};
}

function safeActiveSpec(
	root: string,
	boundary: WorkspaceBoundary,
	direction = resolveDirection(root),
): ActiveSpecPayload {
	const name = direction.item?.spec ?? null;
	if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
		return { name, path: null, content: null };
	}
	const workspace = resolveWorkspaceRoot(root);
	const candidateRoots = [resolve(workspace.dataDir, "specs"), resolve(workspace.workspaceRoot, "specs"), resolve(getLetraDir(root), "specs")];
	const specsRoot = candidateRoots.find((candidate) => existsSync(resolve(candidate, name, "spec.md")) || existsSync(resolve(candidate, name, "acceptance.md"))) ?? candidateRoots[0]!;
	const specDir = resolve(specsRoot, name);
	if (
		specDir !== specsRoot &&
		!specDir.startsWith(`${specsRoot}\\`) &&
		!specDir.startsWith(`${specsRoot}/`)
	) {
		return { name, path: null, content: null };
	}
	const specPath = join(specDir, "spec.md");
	const acceptancePath = join(specDir, "acceptance.md");
	const selectedPath = existsSync(acceptancePath)
		? (existsSync(specPath) ? specPath : acceptancePath)
		: existsSync(specPath)
			? specPath
			: null;
	return {
		name,
		path: selectedPath ? boundary.assertPath(selectedPath).replace(/\\/g, "/") : null,
		content: selectedPath ? readFileSync(boundary.assertPath(selectedPath), "utf-8") : null,
	};
}

function gateIdFromRef(gateRef: string): string {
	return gateRef.replace(/^.*[\\/]/, "").replace(/\.ya?ml$/, "");
}

function loadHarnessManifest(root: string): HarnessManifest | null {
	return loadHarnessForWorkflow(root, loadWorkflow(root));
}

function collectGates(root: string): Gate[] {
	const harness = loadHarnessManifest(root);
	return harness ? Object.values(harness.gates) : [];
}

function collectRoles(root: string): ResolvedFlowRole[] {
	const resolution = resolveActiveFlowFor(root);
	return [...(resolution.flow?.roles ?? [])];
}

function healthPayload(root: string) {
	const workspace = invalidWorkspaceDiagnostic(root);
	if (workspace) return { reasonCode: workspace.code, workspace };
	const record = loadHealthRecord(root);
	return {
		scannedAt: record.lastScanAt ?? null,
		active: getActiveEntries(record),
	};
}

function resourceText(uri: string, text: string, mimeType = "application/json") {
	return {
		contents: [{ uri, mimeType, text }],
	};
}

export type McpToolProfile = "agent" | "full";

/**
 * Tools que só executam com uma sessão humana vinculada pelo host
 * (requireHumanActor). Sem `resolveBoundHumanActor` elas falham sempre com
 * HUMAN_SESSION_REQUIRED, então expô-las só custa contexto ao agente.
 */
export const HUMAN_BOUND_TOOLS: ReadonlySet<string> = new Set([
	"run_migrate_workflow",
	"workflow_create_definition",
	"workflow_create_draft",
	"workflow_update_draft",
	"workflow_publish",
	"workflow_rollback",
]);

/**
 * Perfil `agent`: superfície mínima de um executor de Run. Cada tool listada
 * aqui custa contexto em toda sessão de clientes que não carregam schemas sob
 * demanda; o perfil `full` continua expondo tudo.
 */
/** Tools that work before a workspace is resolved: they are how one gets resolved. */
const WORKSPACE_FREE_TOOLS: ReadonlySet<string> = new Set(["list_workspaces", "select_workspace"]);

export const AGENT_PROFILE_TOOLS: ReadonlySet<string> = new Set([
	// 0. Escolher o workspace da sessão (ITEM-137).
	"list_workspaces",
	"select_workspace",
	// 1. Orientar-se: direção vigente (já traz gates, operations e warnings),
	//    spec do item e referências verificadas por SHA-256.
	"get_direction",
	"get_active_spec",
	"load_reference",
	// 2. Assumir e executar a Run.
	"claim",
	"next_work",
	"execution_event",
	// 3. Provar o trabalho.
	"submit_evidence",
	"validate",
	"complete_ac",
	"security_review",
	// 4. Sair do estágio: avançar (passage), repassar (handoff) ou devolver (rework).
	"request_passage",
	"request_handoff",
	"request_rework",
	// Fora (use --profile full): get_context duplica direction+spec+health;
	// request_transition é coberto por request_passage; create_item/update_item/
	// link_item_spec são planejamento; get_activity, get_spec_catalog, get_health, list_gates,
	// list_roles e workflow_* de leitura são observação/administração.
]);

export interface LetraMcpServerOptions {
	resolveBoundHumanActor?: () => string | null;
	profile?: McpToolProfile;
	version?: string;
}

export function exposesTool(name: string, options: LetraMcpServerOptions = {}): boolean {
	if (HUMAN_BOUND_TOOLS.has(name) && !options.resolveBoundHumanActor) return false;
	if ((options.profile ?? "full") === "agent") return AGENT_PROFILE_TOOLS.has(name);
	return true;
}

export function createLetraMcpServer(root: string, options: LetraMcpServerOptions = {}): McpServer {
	// ITEM-137: the workspace is bound per call, not fixed by the folder the process started in. It starts
	// from --workspace, LETRA_WORKSPACE or a folder in exactly one workspace.json; with none of them (or
	// with several) the tools wait for `select_workspace`.
	const auditedReads = new Set<string>();
	let resolved = true;
	let resolution = resolveWorkspaceRoot(root);
	let workspaceDir = resolution.workspaceDir;
	let boundary: WorkspaceBoundary;
	let workspaceRoot: string;
	let operationRoot: string;
	let workspaceInfo: WorkspaceContext | UnresolvedWorkspace = UNRESOLVED_WORKSPACE;
	const bindWorkspace = (next: WorkspaceResolution) => {
		resolved = true;
		resolution = next;
		workspaceDir = next.workspaceDir;
		// An invalid link may point at a directory that no longer exists. Build the
		// boundary from the caller's existing location in that case so MCP can
		// return the structured diagnostic instead of throwing from realpathSync.
		boundary = createWorkspaceBoundary(next.errorCode === "WORKSPACE_LINK_INVALID" ? next.locationPath : workspaceDir);
		// Preserve the caller's project location while the link is invalid so the
		// operation gateway can emit WORKSPACE_LINK_INVALID before touching any
		// canonical or local projection. A valid link continues to use its
		// canonical workspace root.
		workspaceRoot = next.errorCode === "WORKSPACE_LINK_INVALID" ? next.locationPath : boundary.root;
		operationRoot = workspaceRoot;
		workspaceInfo = workspaceContextOf(next);
		auditedReads.clear();
	};
	const ambiguousAtStart = findAmbiguity(root);
	if (ambiguousAtStart || (resolution.type === "local" && !existsSync(resolution.workspaceDir))) {
		resolved = false;
		boundary = createWorkspaceBoundary(root);
		workspaceRoot = boundary.root;
		operationRoot = workspaceRoot;
	} else {
		bindWorkspace(resolution);
	}
	// MCP is an agent transport. It never creates a human identity or derives one
	// from local filesystem access; a trusted host must explicitly bind a session.
	const mcpActor = () => {
		const client = server.server.getClientVersion();
		return client?.name ? `mcp:${client.name}` : "mcp:unknown";
	};
	const requireHumanActor = () => {
		const actor = options.resolveBoundHumanActor?.();
		if (!actor?.startsWith("human:") || !existsSync(join(getLetraDir(workspaceRoot), "identity", "local.json"))) throw new Error("HUMAN_SESSION_REQUIRED");
		assertOperationLevel(workspaceRoot, actor, "local");
		return actor;
	};
	const server = new McpServer(
		{ name: "letra", version: options.version ?? "0.0.0-dev" },
		// ITEM-27: the orientation reaches an agent that read no file at all.
		{ instructions: mcpServerInstructions() },
	);
	// ITEM-96: the executor of the session on the other end: the runtime, and the id of its session when the environment names one (else this server's pid).
	const sessionExecutor = (): string | null =>
		resolveSessionExecutor(process.env, { pid: process.pid, clientName: server.server.getClientVersion()?.name })?.id ?? null;
	const reply = (value: unknown) => jsonText(value, sessionExecutor(), workspaceInfo);
	// ITEM-105: a client the executor registry does not know is accepted as `<name>:<session>`; this server says so once.
	let unknownExecutorNoticed = false;
	const withUnknownExecutorNotice = <T extends { warnings?: unknown }>(lean: T): T => {
		const session = resolveSessionExecutor(process.env, { pid: process.pid, clientName: server.server.getClientVersion()?.name });
		if (unknownExecutorNoticed || !session || KNOWN_EXECUTOR_IDS.includes(session.runtime) || session.source === "override") return lean;
		unknownExecutorNoticed = true;
		const warnings = Array.isArray(lean.warnings) ? lean.warnings : [];
		return { ...lean, warnings: [...warnings, { code: "EXECUTOR_NOT_IN_REGISTRY", message: `O executor "${session.runtime}" não está no registro de executores; segue como "${session.id}", sem privilégios extras.` }] };
	};
	// Filtra a superfície exposta pelo perfil sem tocar em cada registro abaixo:
	// tools fora do perfil simplesmente não são registradas (nem listadas).
	const registerToolUnfiltered = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
	const workspaceRequiredAnswer = () => {
		const candidates = ambiguousAtStart && !resolved ? ambiguousAtStart.options.map((o) => o.name) : null;
		return {
			outcome: "rejected",
			reasonCode: "WORKSPACE_REQUIRED",
			reason: ambiguousAtStart && !resolved
				? `A pasta ${ambiguousAtStart.folder} pertence a mais de um workspace; escolha um.`
				: "Nenhum workspace foi escolhido para esta sessão.",
			options: listWorkspaceEntries().workspaces
				.filter((w) => !candidates || candidates.includes(w.name))
				.map((w) => ({ id: w.id, name: w.name, path: w.path })),
			nextCommand: 'select_workspace {"workspace":"<id ou nome>"}',
			humanRequired: false,
		};
	};
	server.registerTool = ((name: string, ...rest: unknown[]) => {
		if (!exposesTool(name, options)) return undefined;
		const last = rest.length - 1;
		const handler = rest[last];
		if (!WORKSPACE_FREE_TOOLS.has(name) && typeof handler === "function") {
			rest[last] = (...args: unknown[]) => (resolved ? (handler as (...a: unknown[]) => unknown)(...args) : reply(workspaceRequiredAnswer()));
		}
		return registerToolUnfiltered(name, ...rest);
	}) as typeof server.registerTool;
	const registerResourceUnfiltered = server.registerResource.bind(server) as (...args: unknown[]) => unknown;
	server.registerResource = ((...args: unknown[]) => {
		const last = args.length - 1;
		const callback = args[last];
		if (typeof callback === "function") {
			args[last] = (uri: URL, ...rest: unknown[]) =>
				resolved
					? (callback as (...a: unknown[]) => unknown)(uri, ...rest)
					: resourceText(uri.href, JSON.stringify(withWorkspace(workspaceRequiredAnswer(), UNRESOLVED_WORKSPACE), null, 2));
		}
		return registerResourceUnfiltered(...args);
	}) as typeof server.registerResource;
	const readOnlyAnnotations = {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	};
	const verificationAnnotations = {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	};
	const mutationAnnotations = {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: false,
	};
	const expectedRevision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
	const reason = z.string().trim().min(1).max(500);
	const auditActor = mcpActor;
	// ITEM-40: the workspace direction an agent reads is the assigned one, the
	// same `get_direction` returns without arguments. `resolveAgentDirection`
	// alone ignores the active Run, so the resource and `get_context` carried a
	// revision no operation would compare.
	const auditRead = (resource: string, direction = resolveDirection(workspaceRoot)) => {
		if (invalidWorkspaceDiagnostic(workspaceRoot)) return direction;
		const key = `${resource}:${direction.revision}`;
		if (auditedReads.has(key)) return direction;
		const client = auditActor();
		try {
			logEntry(workspaceRoot, "agent_direction_read", `MCP read: ${resource}`, {
				itemId: direction.item?.id,
				acId: direction.pendingAC?.id,
				details: {
					adapter: "mcp",
					by: client,
					resource,
					revision: direction.revision,
					reason: "Consulta de contexto pelo transporte MCP.",
					outcome: "accepted",
				},
			});
			auditedReads.add(key);
		} catch {
			// Direction is a read contract. Audit sink failure degrades the
			// observation path but cannot make context unavailable.
			(direction as unknown as { mode: string }).mode = "degraded";
			(direction as unknown as { warnings: Array<{ code: string; message: string }> }).warnings = [
				...(direction.warnings ?? []),
				{ code: "AUDIT_DEGRADED", message: "Auditoria indisponível; direção retornada sem registro." },
			];
		}
		return direction;
	};
	const blockedRead = () => {
		const workspace = invalidWorkspaceDiagnostic(workspaceRoot);
		return workspace ? { reasonCode: workspace.code, workspace } : null;
	};

	server.registerTool(
		"list_workspaces",
		{
			description: "Lista os workspaces do Letra com id, nome, caminho e pastas, e diz qual está em uso nesta sessão.",
			inputSchema: {},
			annotations: readOnlyAnnotations,
		},
		async () => reply({ ...listWorkspaceEntries(), current: workspaceInfo }),
	);
	server.registerTool(
		"select_workspace",
		{
			description: "Escolhe o workspace desta sessão (id ou nome). Depois disso toda resposta usa resolution: selected.",
			inputSchema: { workspace: z.string().trim().min(1) },
			annotations: verificationAnnotations,
		},
		async ({ workspace: ref }: { workspace: string }) => {
			const entry = findWorkspaceByRef(ref);
			if (!entry) {
				return reply({
					outcome: "rejected",
					reasonCode: "WORKSPACE_NOT_FOUND",
					reason: `Workspace "${ref}" não encontrado.`,
					options: listWorkspaceEntries().workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path })),
					nextCommand: "list_workspaces",
					humanRequired: false,
				});
			}
			selectWorkspaceForProcess(entry.name);
			bindWorkspace(resolveWorkspaceRoot(root));
			return reply({ outcome: "accepted", reasonCode: "WORKSPACE_SELECTED", reason: `Workspace "${entry.name}" escolhido para esta sessão.` });
		},
	);

	server.registerTool(
		"get_direction",
		{
			description:
				"Retorna a direção vigente e versionada do harness para o workspace atual. Operações e gates: static.*.ref via load_reference.",
			inputSchema: {
					runId: z.string().optional(),
					executorId: z.string().optional(),
					itemId: z.string().optional(),
					since: z.string().optional(),
				},
			annotations: readOnlyAnnotations,
		},
		async (args: { runId?: string; executorId?: string; itemId?: string; since?: string }) => {
				const blocked = blockedRead();
				if (blocked) return reply(blocked);
				// ITEM-47: `since` is checked here, not by the schema, so the refusal is a
				// plain answer and the schema adds only a few tokens to tools/list.
				if (args.since !== undefined && !isRevision(args.since)) {
					return reply({ reasonCode: INVALID_SINCE, message: invalidSinceMessage(args.since) });
				}
				try {
					const { since, ...target } = args;
					const direction = auditRead("direction", resolveDirection(workspaceRoot, target));
					// ITEM-46: the lean form, same revision as the full direction.
					const lean = withUnknownExecutorNotice(leanDirection(presentForSession(direction, sessionExecutor()), workspaceRoot));
					// ITEM-47: the revision the agent holds is the current one, or it is not.
					if (since !== undefined) {
						return reply(answerSince({ revision: direction.revision, scope: directionScope(direction, target.itemId) }, lean, since));
					}
					return reply(lean);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return reply({ reasonCode: message.split(":")[0], message });
			}
		},
	);
	server.registerTool(
		"get_active_spec",
		{
			description: "Retorna a spec ativa e seus critérios de aceitação.",
			inputSchema: { runId: z.string().optional(), executorId: z.string().optional(), itemId: z.string().optional() },
			annotations: readOnlyAnnotations,
		},
		async (args: { runId?: string; executorId?: string; itemId?: string }) => {
			const blocked = blockedRead();
			if (blocked) return reply(blocked);
			try {
				const direction = resolveDirection(workspaceRoot, args);
				auditRead("active-spec", direction);
				return reply(safeActiveSpec(workspaceRoot, boundary, direction));
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return reply({ reasonCode: message.split(":")[0], message });
			}
		},
	);
	server.registerTool(
		"get_health",
		{
			description: "Retorna alertas operacionais ativos do workspace.",
			annotations: readOnlyAnnotations,
		},
		async () => {
			const blocked = blockedRead();
			if (blocked) return reply(blocked);
			auditRead("health");
			return reply(healthPayload(workspaceRoot));
		},
	);
	server.registerTool(
		"validate",
		{
			description: "Valida o workspace pela implementação canônica e registra o resultado.",
			inputSchema: {
				itemId: z.string().regex(/^ITEM-\d+$/i).optional(),
				runId: z.string().trim().min(1).optional(),
				executorId: z.string().trim().min(1).optional(),
				expectedRevision,
				reason,
				idempotencyKey: z.string().trim().min(1).max(200).optional(),
			},
			annotations: verificationAnnotations,
		},
		async (input) =>
			reply(
				await runValidationOperation(operationRoot, {
					...input,
					actor: mcpActor(),
				}),
			),
	);
	server.registerTool(
		"complete_ac",
		{
			description: "Conclui o AC vigente após validar revisão e evidência de regressão.",
			inputSchema: {
				itemId: z.string().regex(/^ITEM-\d+$/i),
				acId: z.string().regex(/^AC\d+(?:\.\d+)*$/i),
				executorId: z.string().trim().min(1).optional(),
				runId: z.string().trim().min(1).optional(),
				expectedRevision,
				evidence: z.array(z.string().trim().min(1).max(500)).max(20),
				reason,
				idempotencyKey: z.string().trim().min(1).max(200).optional(),
			},
			annotations: mutationAnnotations,
		},
		async (input) =>
			reply(
				completeAcOperation(operationRoot, {
					...input,
					actor: mcpActor(),
				}),
			),
	);
	server.registerTool(
		"request_transition",
		{
			description: "Solicita transição do item vigente sem contornar ACs, papéis ou gates.",
			inputSchema: {
				itemId: z.string().regex(/^ITEM-\d+$/i),
				targetStageId: z.string().regex(/^[a-zA-Z0-9._-]+$/),
				expectedRevision,
				reason,
				idempotencyKey: z.string().trim().min(1).max(200).optional(),
			},
			annotations: mutationAnnotations,
		},
		async (input) =>
			reply(
				await requestTransitionOperation(operationRoot, {
					...input,
					actor: mcpActor(),
				}),
			),
	);
	server.registerTool("get_context", { description: "Retorna contexto operacional canônico completo.", annotations: readOnlyAnnotations }, async () => {
		const blocked = blockedRead();
		if (blocked) return reply(blocked);
		const direction = auditRead("context");
		return reply({
			direction,
			spec: safeActiveSpec(workspaceRoot, boundary),
			health: healthPayload(workspaceRoot),
			workflow: loadWorkflow(workspaceRoot),
		});
	});
	server.registerTool("get_activity", { description: "Retorna atividade operacional vigente.", inputSchema: { itemId: z.string().optional() }, annotations: readOnlyAnnotations }, async ({ itemId }) => {
		const blocked = blockedRead();
		if (blocked) return reply(blocked);
		return reply(activityOperation(workspaceRoot, itemId));
	});
	server.registerTool("get_spec_catalog", { description: "Retorna a matriz canônica de specs, disposições e referências.", annotations: readOnlyAnnotations }, async () => {
		const blocked = blockedRead();
		if (blocked) return reply(blocked);
		auditRead("spec-catalog");
		return reply(readSpecCatalog(workspaceRoot));
	});
	server.registerTool("load_reference", { description: "Carrega uma referência da direção e verifica seu hash SHA-256 atual.", inputSchema: { id: z.string(), runId: z.string().optional(), executorId: z.string().optional(), itemId: z.string().optional(), expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }, annotations: readOnlyAnnotations }, async ({ id, runId, executorId, itemId, expectedSha256 }) => {
		const blocked = blockedRead();
		if (blocked) return reply(blocked);
		let direction: ReturnType<typeof resolveDirection>;
		try { direction = resolveDirection(workspaceRoot, { runId, executorId, itemId }); }
		catch (error) { const message = error instanceof Error ? error.message : String(error); return reply({ reasonCode: message.split(":")[0], message }); }
		// ITEM-46: the static parts of the flow (`static.*.ref` of the lean
		// direction) are not files: they are the direction's own operations,
		// gates and references, hashed over the exact content returned here.
		const staticKey = staticKeyOf(id);
		if (staticKey) {
			const { content, sha256 } = staticContent(direction, staticKey);
			const expected = expectedSha256 ?? sha256;
			const verified = expected === sha256;
			return reply({ id, status: verified ? "current" : "stale", reasonCode: verified ? null : "REFERENCE_STALE", expectedSha256: expected, sha256, verified, content });
		}
		const reference = direction.references?.find((entry) => entry.id === id);
		if (!reference) return reply({ reasonCode: "REFERENCE_NOT_FOUND", id });
		const path = boundary.assertPath(join(getLetraDir(workspaceRoot), reference.path));
		if (!reference.available || !existsSync(path)) return reply({ status: "unavailable", reasonCode: "REFERENCE_UNAVAILABLE", id, path: reference.path });
		const content = readFileSync(path, "utf8");
		const sha256 = createHash("sha256").update(content).digest("hex");
		const expected = expectedSha256 ?? reference.sha256;
		const verified = expected === sha256;
		return reply({ id, path: reference.path, status: verified ? "current" : "stale", reasonCode: verified ? null : "REFERENCE_STALE", expectedSha256: expected, sha256, verified, content });
	});
	server.registerTool("next_work", { description: "Pede o próximo item do seu papel: o workflow escolhe, respeita o WIP, puxa da fila ready e faz o claim.", inputSchema: { role: z.string(), executorId: z.string().optional() }, annotations: mutationAnnotations }, async (input) => {
		const executorId = input.executorId ?? sessionExecutor();
		if (!executorId) return reply({ outcome: "rejected", reasonCode: "EXECUTOR_REQUIRED", reason: "Informe executorId: esta sessão não tem um executor derivado.", humanRequired: false });
		return reply(await nextWorkOperation(operationRoot, { ...input, executorId }));
	});
	server.registerTool("claim", { description: "Solicita claim exclusivo.", inputSchema: { itemId: z.string(), executorId: z.string(), capability: z.string(), expectedRevision, reason, ttlMinutes: z.number().optional(), idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await claimOperation(operationRoot, { ...input, actor: mcpActor() })));
	// ITEM-69: who may create, change, activate and remove an item is the
	// published workflow's policy for that action (`actions.<ação>`, else the
	// stage's `actors`). These tools have no human check of their own; the
	// actor is the MCP client. `onBehalfOf` is the human an agent acts for under
	// `agent: on-request`: the engine checks it is the local identity, but cannot
	// prove the human asked, and the MCP never signs (`presence: required` is
	// refused here with HUMAN_PRESENCE_REQUIRED).
	const onBehalfOf = z.string().trim().min(1).optional().describe("Identidade humana local a pedido de quem o agente age (agent: on-request). O motor confere que é a identidade local, mas não prova o pedido.");
	server.registerTool("create_item", { description: "Cria item no primeiro estágio usando a operação canônica. Quem pode criar é a política do workflow publicado para a ação create do estágio (actions.create; senão o campo actors do estágio). O ID incremental é padrão; itemId permite escolher ITEM-N.", inputSchema: { description: z.string().trim().min(1).max(4000), itemId: z.string().trim().optional(), spec: z.string().trim().optional(), runId: z.string().optional(), executorId: z.string().optional(), expectedRevision, reason, onBehalfOf, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async ({ description, itemId, spec, runId, executorId, expectedRevision: revision, reason: why, onBehalfOf: requester, idempotencyKey }) => reply(await createItemOperation(operationRoot, { id: itemId, description, spec, runId, executorId, expectedRevision: revision, reason: why, idempotencyKey, actor: mcpActor(), onBehalfOf: requester })));
	server.registerTool("update_item", { description: "Altera a descrição de um item pela operação canônica. Quem pode alterar é a política do workflow publicado para a ação update do estágio do item (actions.update; senão o campo actors do estágio).", inputSchema: { itemId: z.string().trim().min(1), description: z.string().trim().min(1).max(4000), expectedRevision, reason, onBehalfOf, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async ({ itemId, description, expectedRevision: revision, reason: why, onBehalfOf: requester, idempotencyKey }) => reply(await updateItemOperation(operationRoot, { itemId, description, expectedRevision: revision, reason: why, idempotencyKey, actor: mcpActor(), onBehalfOf: requester })));
	server.registerTool("activate_work", { description: "Ativa um item: entrega-o ao primeiro estágio com papel, com handoff durável. Quem pode ativar é a política do workflow publicado para a ação activate do estágio de origem (actions.activate; senão o campo actors do estágio).", inputSchema: { itemId: z.string().trim().min(1), expectedRevision, reason, onBehalfOf }, annotations: mutationAnnotations }, async ({ itemId, expectedRevision: revision, reason: why, onBehalfOf: requester }) => reply(await activateWorkOperation(operationRoot, { itemId, expectedRevision: revision, reason: why, actor: mcpActor(), onBehalfOf: requester })));
	server.registerTool("delete_item", { description: "Remove um item pela operação canônica. Quem pode remover é a política do workflow publicado para a ação delete do estágio do item (actions.delete; senão o campo actors do estágio). Para impedir agentes, o workflow declara delete: { actors: [human] }.", inputSchema: { itemId: z.string().trim().min(1), expectedRevision, reason, onBehalfOf, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async ({ itemId, expectedRevision: revision, reason: why, onBehalfOf: requester, idempotencyKey }) => reply(await deleteItemOperation(operationRoot, { itemId, expectedRevision: revision, reason: why, idempotencyKey, actor: mcpActor(), onBehalfOf: requester })));
	server.registerTool("link_item_spec", { description: "Vincula uma spec existente e seus ACs ao item pela operação canônica revision-aware.", inputSchema: { itemId: z.string(), specId: z.string().trim().min(1), runId: z.string(), executorId: z.string(), expectedRevision, reason, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await linkItemSpecOperation(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("execution_event", { description: "Registra started, heartbeat, succeeded ou failed.", inputSchema: { itemId: z.string(), status: z.enum(["started", "heartbeat", "succeeded", "failed"]), executorId: z.string(), expectedRevision, reason, message: z.string().optional(), recovery: z.enum(["retry", "release", "handoff", "human"]).optional(), errorCode: z.string().optional(), usage: z.object({ inputTokens: z.number().min(0), outputTokens: z.number().min(0), cacheReadTokens: z.number().min(0).optional(), cacheCreationTokens: z.number().min(0).optional(), model: z.string().optional() }).optional(), idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await recordExecutionEvent(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("submit_evidence", { description: "Registra evidência estruturada confinada.", inputSchema: { itemId: z.string(), executorId: z.string(), expectedRevision, reason, evidence: z.array(z.object({ kind: z.enum(["diff", "file", "command", "test", "artifact"]), value: z.string(), source: z.string(), observedAt: z.string().optional(), sha256: z.string().optional(), exitCode: z.number().optional() })), idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await submitEvidenceOperation(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("security_review", { description: "Executa a revisão de Security escopada ao item, usando baseline e política do harness.", inputSchema: { itemId: z.string(), executorId: z.string(), expectedRevision, reason, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await runSecurityReviewOperation(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("request_handoff", { description: "Solicita handoff atômico.", inputSchema: { itemId: z.string(), to: z.string(), executorId: z.string(), summary: z.string(), evidence: z.array(z.string()), expectedRevision, reason, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await requestHandoffOperation(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("request_passage", { description: "Valida e comita transição, handoff e Run pela operação canônica.", inputSchema: { itemId: z.string(), targetStageId: z.string(), to: z.string(), executorId: z.string(), runId: z.string().trim().min(1).optional(), summary: z.string(), evidence: z.array(z.string()), expectedRevision, reason, idempotencyKey: z.string().trim().min(1).max(200).optional() }, annotations: mutationAnnotations }, async (input) => reply(await requestPassageOperation(operationRoot, { ...input, actor: mcpActor() })));
	server.registerTool("request_rework", { description: "Solicita retrabalho conforme a configuração declarativa do estágio.", inputSchema: { itemId: z.string(), executorId: z.string().trim().min(1).optional(), expectedRevision, reason, acceptanceCriteria: z.array(z.object({ id: z.string().optional(), description: z.string().min(1) })).default([]) }, annotations: mutationAnnotations }, async (input) => reply(await requestReworkOperation(operationRoot, { ...input, actor: mcpActor() })));

	server.registerResource(
		"direction",
		"letra://direction",
		{ title: "Direção vigente do harness", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://direction", JSON.stringify(blocked, null, 2), "application/json");
			return resourceText("letra://direction", JSON.stringify(leanDirection(auditRead("direction"), workspaceRoot), null, 2), "application/json");
		},
	);
	server.registerResource(
		"active-spec",
		"letra://spec/active",
		{ title: "Spec ativa", mimeType: "text/markdown" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://spec/active", JSON.stringify(blocked, null, 2), "application/json");
			auditRead("active-spec");
			return resourceText("letra://spec/active", safeActiveSpec(workspaceRoot, boundary).content ?? "", "text/markdown");
		},
	);
	server.registerResource(
		"spec-catalog",
		"letra://spec-catalog",
		{ title: "Catálogo canônico de specs", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://spec-catalog", JSON.stringify(blocked, null, 2), "application/json");
			auditRead("spec-catalog");
			return resourceText("letra://spec-catalog", JSON.stringify(readSpecCatalog(workspaceRoot), null, 2), "application/json");
		},
	);
	server.registerResource(
		"constitution",
		"letra://constitution",
		{ title: "Constituição do workspace", mimeType: "text/markdown" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://constitution", JSON.stringify(blocked, null, 2), "application/json");
			auditRead("constitution");
			const path = boundary.assertPath(join(getLetraDir(workspaceRoot), "constitution.md"));
			const content = existsSync(path) ? readFileSync(path, "utf-8") : "";

			// Log constitution_read
			logEntry(workspaceRoot, "constitution_read", "Constitution read via MCP", {
				details: {
					adapter: "mcp",
					by: "mcp:constitution-resource",
					available: existsSync(path),
					version: content.match(/\*\*Version:\*\*\s*(.+)/)?.[1]?.trim() ?? null,
				},
			});

			return resourceText("letra://constitution", content, "text/markdown");
		},
	);
	server.registerResource(
		"health",
		"letra://health",
		{ title: "Saúde operacional", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://health", JSON.stringify(blocked, null, 2));
			auditRead("health");
			return resourceText("letra://health", JSON.stringify(healthPayload(workspaceRoot), null, 2));
		},
	);

	const auditHarnessRead = (resource: string) => {
		if (blockedRead()) return false;
		const direction = resolveDirection(workspaceRoot);
		const key = `harness:${resource}:${direction.revision}`;
		if (auditedReads.has(key)) return;
		auditedReads.add(key);
		const client = auditActor();
		logEntry(workspaceRoot, "agent_harness_read", `MCP harness read: ${resource}`, {
			itemId: direction.item?.id,
			acId: direction.pendingAC?.id,
			details: {
				adapter: "mcp",
				by: client,
				resource,
				revision: direction.revision,
				outcome: "accepted",
			},
		});
	};

	server.registerResource(
		"harness-templates",
		"letra://harness/templates",
		{ title: "Templates disponíveis no harness", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://harness/templates", JSON.stringify(blocked, null, 2));
			auditHarnessRead("templates");
			const workflow = loadWorkflow(workspaceRoot);
			const harness = loadHarnessForWorkflow(workspaceRoot, workflow);
			const templateIds = harness ? Object.keys(harness.flows).sort() : [];
			return resourceText("letra://harness/templates", JSON.stringify(templateIds, null, 2));
		},
	);
	server.resource(
		"harness-template",
		new ResourceTemplate("letra://harness/templates/{flowId}", { list: undefined }),
		async (uri, variables) => {
			const blocked = blockedRead();
			if (blocked) return resourceText(uri.href, JSON.stringify(blocked, null, 2));
			const flowId = variables.flowId as string;
			auditHarnessRead(`templates/${flowId}`);
			const workflow = loadWorkflow(workspaceRoot);
			const harness = loadHarnessForWorkflow(workspaceRoot, workflow);
			if (!harness) {
				return resourceText(uri.href, JSON.stringify({ error: "Harness not available" }));
			}
			const template = harness.flows[flowId];
			if (!template) {
				return resourceText(
					uri.href,
					JSON.stringify({ error: `Template "${flowId}" not found` }),
				);
			}
			const resolvedStages = template.stages.map((stage) => {
				const gateId = stage.gate ? gateIdFromRef(stage.gate) : null;
				return {
					id: stage.id,
					name: stage.name,
					order: stage.order,
					zone: stage.zone,
					description: stage.description,
					gate: gateId && harness.gates[gateId] ? harness.gates[gateId] : null,
					roles: stage.agents.map((roleId) => harness.roles[roleId]).filter(Boolean),
					phases: stage.phases,
					activity: stage.activity,
				};
			});
			const policyId = template.defaultPolicy
				? template.defaultPolicy.replace(/^.*[\\/]/, "").replace(/\.json$/, "")
				: null;
			return resourceText(
				uri.href,
				JSON.stringify(
					{
						id: template.id,
						version: template.version,
						name: template.name,
						description: template.description,
						defaultPolicy: template.defaultPolicy,
						stages: resolvedStages,
						gates: Object.values(harness.gates),
						roles: Object.values(harness.roles),
						policy:
							policyId && harness.policies[policyId]
								? harness.policies[policyId]
								: null,
					},
					null,
					2,
				),
			);
		},
	);
	server.registerResource(
		"harness-gates",
		"letra://harness/gates",
		{ title: "Gates do harness", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://harness/gates", JSON.stringify(blocked, null, 2));
			auditHarnessRead("gates");
			return resourceText(
				"letra://harness/gates",
				JSON.stringify(collectGates(workspaceRoot), null, 2),
			);
		},
	);
	server.registerResource(
		"harness-roles",
		"letra://harness/roles",
		{ title: "Roles do harness", mimeType: "application/json" },
		async () => {
			const blocked = blockedRead();
			if (blocked) return resourceText("letra://harness/roles", JSON.stringify(blocked, null, 2));
			auditHarnessRead("roles");
			return resourceText(
				"letra://harness/roles",
				JSON.stringify(collectRoles(workspaceRoot), null, 2),
			);
		},
	);

	server.registerTool(
		"list_gates",
		{
			description: "Lista todos os gates do template ativo do harness.",
			annotations: readOnlyAnnotations,
		},
		async () => {
			const blocked = blockedRead();
			if (blocked) return reply(blocked);
			auditHarnessRead("gates");
			return reply(collectGates(workspaceRoot));
		},
	);
	server.registerTool(
			"list_roles",
			{
				description: "Lista todos os roles do template ativo do harness.",
				annotations: readOnlyAnnotations,
			},
			async () => {
				const blocked = blockedRead();
				if (blocked) return reply(blocked);
				auditHarnessRead("roles");
				return reply(collectRoles(workspaceRoot));
			},
		);

		// ─── Workflow Versioning Tools ─────────────────────────────────────────────
		server.registerTool(
			"workflow_list_definitions",
			{ description: "Lista todas as definições de workflow do workspace.", annotations: readOnlyAnnotations },
			async () => reply(listWorkflowDefinitions(workspaceRoot)),
		);

		server.registerTool(
			"workflow_list_versions",
			{ description: "Lista todas as versões publicadas de um workflow.", inputSchema: { workflowId: z.string() }, annotations: readOnlyAnnotations },
			async ({ workflowId }) => reply(listWorkflowVersions(workspaceRoot, workflowId)),
		);

		server.registerTool(
			"workflow_get_version",
			{ description: "Obtém uma versão específica de um workflow.", inputSchema: { workflowId: z.string(), versionNumber: z.number() }, annotations: readOnlyAnnotations },
			async ({ workflowId, versionNumber }) => reply(getWorkflowVersion(workspaceRoot, workflowId, versionNumber)),
		);

		server.registerTool(
			"workflow_get_active",
			{ description: "Obtém a versão ativa de um workflow.", inputSchema: { workflowId: z.string() }, annotations: readOnlyAnnotations },
			async ({ workflowId }) => reply(getActiveWorkflowVersion(workspaceRoot, workflowId)),
		);

		server.registerTool(
			"workflow_get_draft",
			{ description: "Obtém o rascunho atual de um workflow.", inputSchema: { workflowId: z.string() }, annotations: readOnlyAnnotations },
			async ({ workflowId }) => reply(getWorkflowDraft(workspaceRoot, workflowId)),
		);

		server.registerTool(
			"run_migrate_workflow",
			{
				description: "Migra uma Run para uma versão publicada de workflow com autorização humana assinada.",
				inputSchema: { runId: z.string(), toWorkflowVersionId: z.string(), toStageId: z.string(), expectedRunRevision: z.number().int().positive(), expectedRevision, reason },
				annotations: mutationAnnotations,
			},
			async (input) => {
				const actor = requireHumanActor();
				const details = { runId: input.runId, toWorkflowVersionId: input.toWorkflowVersionId, toStageId: input.toStageId, expectedRunRevision: input.expectedRunRevision, expectedDirectionRevision: input.expectedRevision, reason: input.reason };
				const proof = signLocalOperation(workspaceRoot, actor, "run.workflow.migrate", details);
				return reply(migrateRunWorkflowOperation(operationRoot, { ...input, actor, proof }));
			},
		);

		server.registerTool(
					"workflow_create_definition",
					{
						description: "Cria uma nova definição de workflow.",
						inputSchema: { name: z.string(), description: z.string().optional() },
						annotations: mutationAnnotations,
					},
					async (input) => reply(createWorkflowDefinition(workspaceRoot, { ...input, actor: requireHumanActor() })),
				);

				server.registerTool(
					"workflow_create_draft",
					{
						description: "Cria um rascunho para edição de um workflow.",
						inputSchema: { workflowId: z.string(), basedOnVersionNumber: z.number().optional() },
						annotations: mutationAnnotations,
					},
					async ({ workflowId, basedOnVersionNumber }) => reply(createWorkflowDraft(workspaceRoot, workflowId, requireHumanActor(), basedOnVersionNumber)),
				);

				server.registerTool(
					"workflow_update_draft",
				{
					description: "Atualiza o conteúdo de um rascunho.",
					inputSchema: {
						workflowId: z.string(),
						expectedRevision: z.number(),
						content: z.record(z.unknown()),
						changeSummary: z.string().optional(),
					},
					annotations: mutationAnnotations,
				},
				async (input) => reply(updateWorkflowDraft(workspaceRoot, input.workflowId, { actor: requireHumanActor(), expectedRevision: input.expectedRevision, content: input.content as Parameters<typeof updateWorkflowDraft>[2]["content"], changeSummary: input.changeSummary })),
			);

			server.registerTool(
				"workflow_validate_draft",
				{ description: "Valida o conteúdo do rascunho atual.", inputSchema: { workflowId: z.string() }, annotations: verificationAnnotations },
				async ({ workflowId }) => reply(validateWorkflowContent(getWorkflowDraft(workspaceRoot, workflowId).content)),
			);

			server.registerTool(
				"workflow_publish",
				{
					description: "Publica o rascunho como nova versão. Publicar exige a assinatura do humano com presença (workflow.publish é signed); o MCP nunca assina, então esta ferramenta recusa com SIGNED_OPERATION_REQUIRED. O humano publica pelo board ou com `letra flow workflow publish <id>` num terminal interativo.",
					inputSchema: { workflowId: z.string(), expectedRevision: z.number(), reason },
					annotations: mutationAnnotations,
				},
				async (input) => reply(publishWorkflowDraft(workspaceRoot, input.workflowId, { expectedRevision: input.expectedRevision, actor: requireHumanActor(), reason: input.reason })),
			);

			server.registerTool(
						"workflow_rollback",
						{
							description: "Faz rollback para uma versão anterior (publica nova versão derivada).",
							inputSchema: { workflowId: z.string(), versionNumber: z.number(), reason },
							annotations: mutationAnnotations,
						},
						async (input) => { const actor = requireHumanActor(); const proof = signLocalOperation(workspaceRoot, actor, "workflow.rollback", { workflowId: input.workflowId, versionNumber: input.versionNumber, reason: input.reason }); return reply(rollbackWorkflowVersion(workspaceRoot, input.workflowId, { versionNumber: input.versionNumber, actor, reason: input.reason, proof })); },
					);

					return server;
}

export async function startLetraMcpServer(root: string, options: Pick<LetraMcpServerOptions, "profile" | "version"> = {}): Promise<void> {
	const server = createLetraMcpServer(root, options);
	await server.connect(new StdioServerTransport());
}
