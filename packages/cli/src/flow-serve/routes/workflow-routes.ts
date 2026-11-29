import { normalizeStageZone } from "@letra/types";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
	UpdateWorkflowConfigResult,
	Workflow,
	WorkflowLocation,
	updateWorkflowConfig,
} from "../../commands/flow-init.js";
import type { HarnessManifest } from "../../harness/types.js";
import type { resolveActiveFlowFor } from "../../flow-definition/resolve.js";
import { HttpBodyError, readJson, sendError, sendJson } from "../http.js";
import type { RouteHandler } from "../router.js";
import {
	createWorkflowDefinition,
	createWorkflowDraft,
	getWorkflowDraft,
	getWorkflowVersion,
	listWorkflowDefinitions,
	listWorkflowVersions,
	publishWorkflowDraft,
	rollbackWorkflowVersion,
	updateWorkflowDraft,
	validateWorkflowContent,
	type WorkflowDefinitionContent,
	getActiveWorkflowVersion,
	listWorkflowDraftRevisions,
	workflowPublicationDetails,
} from "../../workflow-versions/service.js";
import { signLocalOperation } from "../../identity/signing.js";

export interface WorkflowRouteDependencies {
	updateWorkflowConfig: typeof updateWorkflowConfig;
	resolveActiveFlow: typeof resolveActiveFlowFor;
	detectWorkspaceName: (root: string) => string | null;
	loadHarness: (root: string) => HarnessManifest | null;
	createFromTemplate: (
		root: string,
		template: string,
		options: { name?: string; tools?: string[] },
		harness: HarnessManifest | null,
	) => Workflow;
	broadcast: () => void;
	resolveHumanActor?: (req: Parameters<RouteHandler>[0]["req"]) => string | null;
}

function sendBodyError(error: unknown, res: Parameters<typeof sendError>[0]): void {
	if (error instanceof HttpBodyError) sendError(res, error.status, error.message);
	else sendError(res, 400, (error as Error).message);
}

/** ITEM-79: a refusal decided on the workflow re-read under the lock (404, busy lock 409). */
function sendConfigRefusal(
	result: Extract<UpdateWorkflowConfigResult, { ok: false }>,
	res: Parameters<typeof sendError>[0],
): void {
	sendError(res, result.status, result.error);
}

const WEB_UI_WRITE = { source: "web-ui", skipSitrep: true, quiet: true } as const;

function normalizedPath(path: string): string {
	return path.replace(/\\/g, "/");
}

function stableLocationId(path: string): string {
	const normalized = normalizedPath(path).toLowerCase();
	let hash = 2166136261;
	for (const char of normalized) {
		hash ^= char.charCodeAt(0);
		hash = Math.imul(hash, 16777619);
	}
	const name =
		normalized
			.split("/")
			.filter(Boolean)
			.pop()
			?.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "project";
	return `loc-${name}-${(hash >>> 0).toString(36)}`;
}

function labelFromPath(path: string, fallback = "Projeto"): string {
	return normalizedPath(path).split("/").filter(Boolean).pop() || fallback;
}

function assertProjectDirectory(path: string): string {
	const resolved = resolve(path);
	if (!existsSync(resolved)) throw new Error("A pasta de projeto não existe.");
	return resolved;
}

function linkPathFor(locationPath: string): string {
	return join(resolve(locationPath), ".letra-link");
}

function readLink(locationPath: string): string | null {
	const path = linkPathFor(locationPath);
	if (!existsSync(path)) return null;
	return readFileSync(path, "utf-8").trim();
}

function writeLocationLink(locationPath: string, dataDir: string): void {
	const resolved = assertProjectDirectory(locationPath);
	writeFileSync(join(resolved, ".letra-link"), `${dataDir}\n`, "utf-8");
}

function removeLocationLinkIfOwned(locationPath: string, dataDir: string): boolean {
	const path = linkPathFor(locationPath);
	const current = readLink(locationPath);
	if (!current || normalizedPath(current) !== normalizedPath(dataDir)) return false;
	unlinkSync(path);
	return true;
}

export function createWorkflowRoutes(dependencies: WorkflowRouteDependencies): RouteHandler {
	return async ({ method, path, req, res, workspaceRoot, workspaceDir, workflow }) => {
		if (path === "/api/workflow-definitions" && method === "GET") {
			sendJson(res, 200, listWorkflowDefinitions(workspaceRoot));
			return true;
		}
		if (path === "/api/workflow-definitions" && method === "POST") {
			try {
				const actor = dependencies.resolveHumanActor?.(req);
				if (!actor) { sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED"); return true; }
				const data = await readJson<{ name: string; description?: string; content?: WorkflowDefinitionContent; duplicateFrom?: { workflowId: string; versionNumber: number } }>(req);
				sendJson(res, 201, createWorkflowDefinition(workspaceRoot, { ...data, actor }));
			} catch (error) { sendBodyError(error, res); }
			return true;
		}
		const definitionMatch = path.match(/^\/api\/workflow-definitions\/([^/]+)(?:\/(.+))?$/);
		if (definitionMatch) {
			const workflowId = decodeURIComponent(definitionMatch[1]);
			const action = definitionMatch[2] ?? "";
			try {
				if (action === "versions" && method === "GET") sendJson(res, 200, listWorkflowVersions(workspaceRoot, workflowId));
				else if (action.startsWith("versions/") && method === "GET") sendJson(res, 200, getWorkflowVersion(workspaceRoot, workflowId, Number(action.split("/")[1])));
				else if (action === "draft" && method === "GET") sendJson(res, 200, getWorkflowDraft(workspaceRoot, workflowId));
				else if (action === "draft-revisions" && method === "GET") sendJson(res, 200, listWorkflowDraftRevisions(workspaceRoot, workflowId));
				else if (action === "active" && method === "GET") sendJson(res, 200, getActiveWorkflowVersion(workspaceRoot, workflowId));
				else if (action === "draft" && method === "POST") { const actor = dependencies.resolveHumanActor?.(req); if (!actor) { sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED"); return true; } const data = await readJson<{ basedOnVersionNumber?: number }>(req); sendJson(res, 201, createWorkflowDraft(workspaceRoot, workflowId, actor, data.basedOnVersionNumber)); }
				else if (action === "draft" && method === "PATCH") {
					const actor = dependencies.resolveHumanActor?.(req);
					if (!actor) { sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED"); return true; }
					const data = await readJson<{ expectedRevision: number; content: WorkflowDefinitionContent; changeSummary?: string }>(req);
					sendJson(res, 200, updateWorkflowDraft(workspaceRoot, workflowId, { ...data, actor }));
				}
				else if (action === "validate" && method === "POST") sendJson(res, 200, validateWorkflowContent(getWorkflowDraft(workspaceRoot, workflowId).content));
				else if (action === "publish" && method === "POST") { const data = await readJson<{ expectedRevision: number; reason: string }>(req); const actor = dependencies.resolveHumanActor?.(req); if (!actor) { sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED"); return true; } const proof = signLocalOperation(workspaceRoot, actor, "workflow.publish", workflowPublicationDetails(getWorkflowDraft(workspaceRoot, workflowId).content, data.reason)); sendJson(res, 201, publishWorkflowDraft(workspaceRoot, workflowId, { expectedRevision: data.expectedRevision, reason: data.reason, actor, proof })); dependencies.broadcast(); }
				else if (action === "rollback" && method === "POST") { const data = await readJson<{ versionNumber: number; reason: string }>(req); const actor = dependencies.resolveHumanActor?.(req); if (!actor) { sendError(res, 403, "HUMAN_CONFIRMATION_REQUIRED"); return true; } const proof = signLocalOperation(workspaceRoot, actor, "workflow.rollback", { workflowId, versionNumber: data.versionNumber, reason: data.reason }); sendJson(res, 201, rollbackWorkflowVersion(workspaceRoot, workflowId, { ...data, actor, proof })); dependencies.broadcast(); }
				else return false;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const status = message.startsWith("DRAFT_REVISION_CONFLICT") ? 409 : message.startsWith("WORKFLOW_INVALID") ? 422 : message.includes("NOT_FOUND") ? 404 : 400;
				sendError(res, status, message);
			}
			return true;
		}
		if (path === "/api/workflow" && method === "GET") {
			sendJson(res, 200, workflow ?? { error: "No workflow found" });
			return true;
		}
		if (path === "/api/workflow/active-flow" && method === "GET") {
			sendJson(
				res,
				200,
				dependencies.resolveActiveFlow(workspaceRoot, workflow).flow ?? null,
			);
			return true;
		}
		if (path === "/api/workflow/template" && method === "POST") {
			try {
				const data = await readJson<{
					template: string;
					name?: string;
					tools?: string[];
					stages?: Array<{
						id: string;
						name: string;
						zone?: Workflow["stages"][number]["zone"];
					}>;
				}>(req);
				// ITEM-79: only stages, template, name and tools come from the new
				// workflow; items, specLinks and locations come from the workflow
				// re-read under the lock. (Replacing stages here bypasses the
				// version of ITEM-11 AC6; that is its own item.)
				const custom = data.stages
					? {
							name: data.name ?? dependencies.detectWorkspaceName(workspaceRoot) ?? "Personalizado",
							stages: data.stages.map((stage, order) => ({ ...stage, order })),
							tools: data.tools,
							template: undefined,
						}
					: null;
				const fromTemplate = custom
					? null
					: dependencies.createFromTemplate(
							workspaceRoot,
							data.template,
							{ name: data.name, tools: data.tools },
							dependencies.loadHarness(workspaceRoot),
						);
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					// The setup wizard creates the first workflow through this route.
					whenMissing: () =>
						fromTemplate ?? {
							version: "1.0",
							name: custom?.name ?? "Personalizado",
							createdAt: new Date().toISOString(),
							updatedAt: new Date().toISOString(),
							stages: [],
							items: [],
							tools: [],
						},
					mutate: (current) => {
						if (custom) {
							current.name = custom.name;
							current.stages = custom.stages;
							if (custom.tools) current.tools = custom.tools;
							current.template = undefined;
							return;
						}
						if (!fromTemplate) return;
						const nextStages = fromTemplate.stages ?? [];
						current.name = fromTemplate.name;
						current.stages = nextStages;
						current.template = fromTemplate.template;
						if (fromTemplate.tools && fromTemplate.tools.length > 0) current.tools = fromTemplate.tools;
						current.tools ??= [];
						// Keep each item's stage if it still exists in the new template,
						// otherwise relocate it to the first preparation stage.
						const fallbackStage =
							nextStages.find((s) => normalizeStageZone(s.zone) === "preparation")?.id ??
							nextStages[0]?.id ??
							"backlog";
						const stageIds = new Set(nextStages.map((s) => s.id));
						current.items = current.items.map((item) =>
							stageIds.has(item.stage) ? item : { ...item, stage: fallbackStage },
						);
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				dependencies.broadcast();
				sendJson(res, 200, written.workflow);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workflow" && method === "PATCH") {
			try {
				const data =
					await readJson<Partial<Pick<Workflow, "stages" | "name" | "description">>>(req);
				// ITEM-11 AC6: stages change only through a workflow version (draft
				// and publish), where the policy lives; replacing them here bypassed it.
				if (data.stages !== undefined) {
					sendJson(res, 409, {
						error: "STAGES_REQUIRE_PUBLISH",
						reason: "Os estágios só mudam por uma versão do workflow: crie um rascunho e publique-o.",
						nextCommand: "letra flow workflow draft <workflow-id>",
					});
					return true;
				}
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					mutate: (current) => {
						if (data.name !== undefined) current.name = data.name;
						if (data.description !== undefined) current.description = data.description;
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				dependencies.broadcast();
				sendJson(res, 200, written.workflow);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workflow/adapters" && method === "GET") {
			try {
				const { ADAPTER_REGISTRY } = await import("../../adapters/registry.js");
				const { existsSync } = await import("node:fs");
				const { join } = await import("node:path");
				const activeTools = workflow?.tools ?? [];
				const adapters = Object.values(ADAPTER_REGISTRY).map((adapter) => ({
					id: adapter.id,
					displayName: adapter.displayName,
					capabilities: adapter.capabilities,
					detectionPaths: adapter.detectionPaths,
					active: activeTools.includes(adapter.id),
					detected: adapter.detectionPaths.some((p) =>
						existsSync(join(workspaceRoot, p)),
					),
				}));
				sendJson(res, 200, adapters);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workflow/adapters" && method === "PATCH") {
			try {
				const data = await readJson<{ tools: string[] }>(req);
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					mutate: (current) => {
						current.tools = data.tools;
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				dependencies.broadcast();
				sendJson(res, 200, { tools: written.workflow.tools });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workflow/locations" && method === "POST") {
			try {
				const data = await readJson<{
					id?: string;
					path?: string;
					label?: string;
					adapters?: string[];
					locations?: Array<{
						id?: string;
						path: string;
						label?: string;
						adapters?: string[];
					}>;
				}>(req);
				const inputs =
					Array.isArray(data.locations) && data.locations.length > 0
						? data.locations
						: data.path
							? [
									{
										id: data.id,
										path: data.path,
										label: data.label,
										adapters: data.adapters,
									},
								]
							: [];
				if (inputs.length === 0) throw new Error("Informe ao menos uma pasta de projeto.");
				// Input checked before the lock; the entries are matched by id (or
				// path) on the workflow re-read under it (ITEM-79).
				const requested: WorkflowLocation[] = inputs.map((input, index) => {
					const projectPath = normalizedPath(assertProjectDirectory(input.path));
					return {
						id: input.id || stableLocationId(projectPath),
						path: projectPath,
						label: input.label || labelFromPath(projectPath, `Projeto ${index + 1}`),
						adapters: Array.isArray(input.adapters) ? [...new Set(input.adapters)] : [],
					};
				});
				let added: WorkflowLocation[] = [];
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					mutate: (current) => {
						current.locations ??= [];
						const locations = current.locations;
						added = requested.map((location) => {
							const existing = locations.find(
								(candidate) =>
									candidate.id === location.id ||
									normalizedPath(candidate.path) === location.path,
							);
							if (!existing) {
								locations.push(location);
								return location;
							}
							existing.path = location.path;
							existing.label = location.label;
							existing.adapters = location.adapters;
							return existing;
						});
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				for (const location of added) writeLocationLink(location.path, workspaceDir);
				dependencies.broadcast();
				sendJson(res, 200, added.length === 1 ? added[0] : { locations: added });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path.startsWith("/api/workflow/locations/") && method === "PATCH") {
			try {
				const locationId = path.split("/").pop();
				const data = await readJson<{ label?: string; path?: string }>(req);
				const nextPath =
					data.path !== undefined ? normalizedPath(assertProjectDirectory(data.path)) : undefined;
				let updated: WorkflowLocation | undefined;
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					mutate: (current) => {
						// ITEM-79 AC5: decided on the re-read state, so a location removed
						// meanwhile is not recreated.
						const location = current.locations?.find((l) => l.id === locationId);
						if (!location) return { status: 404, error: "Location not found" };
						if (data.label !== undefined) location.label = data.label;
						if (nextPath !== undefined) location.path = nextPath;
						updated = location;
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				if (!updated) {
					sendError(res, 404, "Location not found");
					return true;
				}
				if (nextPath !== undefined) writeLocationLink(updated.path, workspaceDir);
				dependencies.broadcast();
				sendJson(res, 200, updated);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path.startsWith("/api/workflow/locations/") && method === "DELETE") {
			try {
				const locationId = path.split("/").pop();
				let removed: WorkflowLocation | undefined;
				const written = await dependencies.updateWorkflowConfig(workspaceRoot, {
					...WEB_UI_WRITE,
					mutate: (current) => {
						const index = current.locations?.findIndex((l) => l.id === locationId) ?? -1;
						if (!current.locations || index === -1) return { status: 404, error: "Location not found" };
						[removed] = current.locations.splice(index, 1);
					},
				});
				if (!written.ok) {
					sendConfigRefusal(written, res);
					return true;
				}
				const linkRemoved = removed
					? removeLocationLinkIfOwned(removed.path, workspaceDir)
					: false;
				dependencies.broadcast();
				sendJson(res, 200, { ok: true, linkRemoved });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (
			path.startsWith("/api/workflow/locations/") &&
			path.endsWith("/repair-link") &&
			method === "POST"
		) {
			try {
				const locationId = path.split("/").at(-2);
				if (!workflow) {
					sendError(res, 404, "No workflow");
					return true;
				}
				const location = workflow.locations?.find((l) => l.id === locationId);
				if (!location) {
					sendError(res, 404, "Location not found");
					return true;
				}
				writeLocationLink(location.path, workspaceDir);
				sendJson(res, 200, {
					ok: true,
					location,
					linkPath: normalizedPath(linkPathFor(location.path)),
					dataDir: normalizedPath(workspaceDir),
				});
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		// ITEM-11 AC4: `/api/move` was removed. It moved any item to any stage on
		// any method, GET included, without a session, an actor or a gate check.
		// Items move only through `operation passage` and the gate decisions.
		return false;
	};
}
