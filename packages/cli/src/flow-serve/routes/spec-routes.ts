import type { UpdateWorkflowConfigResult, updateWorkflowConfig } from "../../commands/flow-init.js";
import type { clearSpec, loadResolvedSpecs, validateSpec, writeSpec } from "../specs.js";
import { HttpBodyError, readJson, sendError, sendJson } from "../http.js";
import type { RouteHandler } from "../router.js";
import { readSpecCatalog } from "../../spec-catalog/service.js";

export interface SpecRouteDependencies {
	loadResolvedSpecs: typeof loadResolvedSpecs;
	writeSpec: typeof writeSpec;
	clearSpec: typeof clearSpec;
	validateSpec: typeof validateSpec;
	updateWorkflowConfig: typeof updateWorkflowConfig;
	broadcast: () => void;
}

interface SpecBody {
	id?: string;
	content?: string;
}

function specIdFrom(path: string): string {
	return decodeURIComponent(path.replace("/api/specs/", "").split("/")[0] ?? "");
}

function sendBodyError(error: unknown, res: Parameters<typeof sendError>[0]): void {
	if (error instanceof HttpBodyError) {
		sendError(res, error.status, error.message);
		return;
	}
	sendError(res, 400, (error as Error).message);
}

/**
 * ITEM-79: a spec link is written on the workflow re-read under the lock.
 * Without a workflow there is nothing to link; the spec file still counts.
 */
function linkWritten(
	result: UpdateWorkflowConfigResult,
	res: Parameters<typeof sendError>[0],
): boolean {
	if (result.ok || result.status === 404) return true;
	sendError(res, result.status, result.error);
	return false;
}

export function createSpecRoutes(dependencies: SpecRouteDependencies): RouteHandler {
	return async ({ method, path, req, res, workspaceRoot, workspaceDir, workflow }) => {
		if (path === "/api/spec-catalog" && method === "GET") {
			try {
				sendJson(res, 200, readSpecCatalog(workspaceRoot));
			} catch {
				sendJson(res, 200, null);
			}
			return true;
		}
		if (path === "/api/specs" && method === "GET") {
			try {
				sendJson(res, 200, dependencies.loadResolvedSpecs(workspaceRoot, workflow));
			} catch {
				sendJson(res, 200, []);
			}
			return true;
		}

		if (path === "/api/specs" && method === "POST") {
			try {
				const { id, content } = await readJson<SpecBody>(req);
				if (!id || !content) {
					sendError(res, 400, "id and content required");
					return true;
				}
				dependencies.writeSpec(workspaceDir, id, content);
				const linked = await dependencies.updateWorkflowConfig(workspaceRoot, {
					source: "web-ui",
					skipSitrep: true,
					quiet: true,
					mutate: (current) => {
						current.specLinks ??= {};
						current.specLinks[id] = { path: `specs/${id}/spec.md` };
					},
				});
				if (!linkWritten(linked, res)) return true;
				if (linked.ok) dependencies.broadcast();
				sendJson(res, 200, { id, content });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}

		if (!path.startsWith("/api/specs/")) return false;
		const specId = specIdFrom(path);

		if (method === "POST" && path.endsWith("/validate")) {
			sendJson(res, 200, dependencies.validateSpec(workspaceDir, specId));
			return true;
		}

		if (method === "DELETE") {
			if (!specId) {
				sendError(res, 400, "spec id required");
				return true;
			}
			try {
				dependencies.clearSpec(workspaceDir, specId);
				const unlinked = await dependencies.updateWorkflowConfig(workspaceRoot, {
					source: "web-ui",
					skipSitrep: true,
					quiet: true,
					mutate: (current) => {
						if (current.specLinks) delete current.specLinks[specId];
					},
				});
				if (!linkWritten(unlinked, res)) return true;
				if (unlinked.ok) dependencies.broadcast();
				sendJson(res, 200, { deleted: specId });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}

		if (method === "PUT") {
			try {
				const { content } = await readJson<SpecBody>(req);
				if (content === undefined) {
					sendError(res, 400, "content required");
					return true;
				}
				// ITEM-79: the content lives in the spec file. Rewriting the whole
				// workflow only to bump updatedAt could undo an item change.
				dependencies.writeSpec(workspaceDir, specId, content);
				dependencies.broadcast();
				sendJson(res, 200, { id: specId, content });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}

		return false;
	};
}
