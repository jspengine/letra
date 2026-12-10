import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { writeWorkflow } from "../../commands/flow-init.js";
import type { HarnessManifest } from "../../harness/types.js";
import type { listWorkspaces } from "../../workspace/index.js";
import type {
	analyzeWorkspaceSetup,
	createWorkflowFromTemplate,
	planWorkspaceSetup,
} from "../workspace.js";
import { workflowLocations } from "../workspace.js";
import { getLetraDir, resolveWorkspaceRoot } from "../../workspace/resolver.js";
import { HttpBodyError, readJson, sendError, sendJson } from "../http.js";
import type { RouteHandler } from "../router.js";

export interface WorkspaceRouteDependencies {
	listWorkspaces: typeof listWorkspaces;
	switchWorkspace: (root: string) => void;
	switchDirectory: (directory: string | null) => void;
	activeWorkspaceRoot: () => string;
	activeDirectory: () => string | null;
	createFromTemplate: typeof createWorkflowFromTemplate;
	writeWorkflow: typeof writeWorkflow;
	analyzeSetup: typeof analyzeWorkspaceSetup;
	planSetup: typeof planWorkspaceSetup;
	loadHarness: (root: string) => HarnessManifest | null;
}

function sendBodyError(error: unknown, res: Parameters<typeof sendError>[0]): void {
	if (error instanceof HttpBodyError) sendError(res, error.status, error.message);
	else sendError(res, 400, (error as Error).message);
}

function resolveUserPath(path: string, fallback = process.cwd()): string {
	const input = path.trim();
	if (!input) return resolve(fallback);
	if (input === "~") return homedir();
	if (input.startsWith("~/") || input.startsWith("~\\")) {
		return resolve(homedir(), input.slice(2));
	}
	return resolve(input);
}

export const WORKSPACE_INIT_REQUIRED = "WORKSPACE_INIT_REQUIRED";

function shellArg(value: string): string {
	return /^[\w./:\\-]+$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** The `letra init` command that creates what the board was asked to create. */
export function initCommandFor(data: Record<string, unknown>): string {
	const locations = Array.isArray(data.locations)
		? (data.locations as Array<{ path?: unknown }>)
		: [];
	const directories = Array.isArray(data.directories) ? (data.directories as unknown[]) : [];
	const folder = String(locations[0]?.path ?? directories[0] ?? "").trim();
	const name = String(data.name ?? "").trim();
	const parts = ["letra", "init"];
	if (folder) parts.push(shellArg(folder));
	if (name) parts.push("--workspace", shellArg(name));
	return parts.join(" ");
}

function templates(harness: HarnessManifest | null) {
	if (!harness) return [];
	return Object.values(harness.flows).map((flow) => {
		const gateIds = new Set(
			flow.stages
				.map((stage) => stage.gate)
				.filter((gate): gate is string => !!gate)
				.map((gate) => gate.replace(/^.*[\\/]/, "").replace(/\.ya?ml$/, "")),
		);
		const gates = [...gateIds].flatMap((id) => (harness.gates[id] ? [harness.gates[id]] : []));
		const roleIds = new Set(flow.stages.flatMap((stage) => stage.agents ?? []));
		const roles = [...roleIds].flatMap((id) => (harness.roles[id] ? [harness.roles[id]] : []));
		const policyRefs = new Set(
			gates.flatMap((gate) =>
				gate.policyRef
					? [gate.policyRef.replace(/^.*[\\/]/, "").replace(/\.json$/, "")]
					: [],
			),
		);
		const policies = [...policyRefs].flatMap((id) =>
			harness.policies?.[id] ? [harness.policies[id]] : [],
		);
		return { ...flow, gates, roles, policies };
	});
}

export function createWorkspaceRoutes(dependencies: WorkspaceRouteDependencies): RouteHandler {
	return async ({ method, path, req, res, url, workspaceRoot, workspaceDir }) => {
		if (path === "/api/workspaces" && method === "GET") {
			try {
				// Source of truth para a listagem: os workspaces registrados no
				// registry external (~/.letra/workspaces) + o workspace ATIVO do cwd
				// (que tem .letra/workflow.json mas não precisa estar registrado).
				const registered = dependencies.listWorkspaces() as unknown as Array<
					Record<string, unknown>
				>;
				const active = workspaceRoot;
				const hasActive =
					typeof active === "string" &&
					active.length > 0 &&
					existsSync(join(getLetraDir(active), "workflow.json"));
				const workspaces: Array<Record<string, unknown>> = hasActive
					? registered.some((w) => String(w.root ?? "") === active)
						? registered
						: [
								{
									id: "ws-active",
									name: active.split(/[/\\]/).pop() ?? "workspace",
									root: active,
									createdAt: new Date().toISOString(),
								},
								...registered,
							]
					: registered;
				sendJson(
					res,
					200,
					workspaces.map((workspace) => {
						const legacy = workspace as unknown as Record<string, unknown>;
						const root = String(legacy.root || "");
						const dataDir = root ? getLetraDir(root) : null;
						const wfPath = dataDir ? join(dataDir, "workflow.json") : null;
						let wf: Record<string, unknown> | null = null;
						if (wfPath && existsSync(wfPath)) {
							try {
								wf = JSON.parse(readFileSync(wfPath, "utf-8")) as Record<
									string,
									unknown
								>;
							} catch {}
						}
						const wfLocations =
							wf && Array.isArray(wf.locations)
								? (wf.locations as Array<Record<string, unknown>>)
								: [];
						return {
							...workspace,
							description: String(legacy.description || wf?.description || ""),
							slug:
								legacy.slug ||
								String(workspace.name ?? "")
									.toLowerCase()
									.replace(/[^a-z0-9]+/g, "-"),
							root: root,
							dataDir,
							directories:
								legacy.directories ||
								wfLocations.map((l) => String(l?.path ?? "")).filter(Boolean),
							tools: legacy.tools || (wf && Array.isArray(wf.tools) ? wf.tools : []),
							template: legacy.template || String(wf?.template || "padrao"),
						};
					}),
				);
			} catch {
				sendJson(res, 200, []);
			}
			return true;
		}
		if (path === "/api/workspace/switch" && method === "POST") {
			try {
				const data = await readJson<{
					root?: string;
					workspaceRoot?: string;
					projectRoot?: string;
				}>(req);
				const root = data.root || data.workspaceRoot || data.projectRoot;
				if (root) dependencies.switchWorkspace(resolve(root));
				const activeRoot = dependencies.activeWorkspaceRoot();
				const activeResolution = resolveWorkspaceRoot(activeRoot);
				sendJson(res, 200, {
					ok: true,
					workspaceRoot: activeRoot,
					dataDir: activeResolution.workspaceDir,
					locationPath: activeResolution.locationPath,
					projectRoot: activeRoot,
				});
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workspace/directory/switch" && method === "POST") {
			try {
				const data = await readJson<{ directory?: string | null }>(req);
				dependencies.switchDirectory(data.directory || null);
				sendJson(res, 200, { ok: true, activeDirectory: dependencies.activeDirectory() });
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workspace/setup/analyze" && method === "POST") {
			try {
				const data = await readJson<{ name?: string; root?: string }>(req);
				sendJson(
					res,
					200,
					dependencies.analyzeSetup({
						name: String(data.name || "").trim(),
						root: String(data.root || "").trim(),
					}),
				);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/workspace/setup/plan" && method === "POST") {
			try {
				const data = await readJson<{
					proposalId?: string;
					workspaceRoot?: string;
					dataDir?: string;
					name?: string;
					template?: string;
					locations?: Array<{
						id: string;
						label: string;
						path: string;
						adapters: string[];
					}>;
				}>(req);
				const locations = Array.isArray(data.locations) ? data.locations : [];
				const tools = [...new Set(locations.flatMap((location) => location.adapters))];
				const root = resolveUserPath(
					String(data.dataDir || data.workspaceRoot || workspaceDir || ""),
				);
				const workflow = dependencies.createFromTemplate(
					root,
					String(data.template || "padrao"),
					{ name: String(data.name || "Workspace"), tools },
					dependencies.loadHarness(workspaceRoot),
				);
				workflow.locations = workflowLocations(locations, root);
				sendJson(
					res,
					200,
					dependencies.planSetup({
						proposalId: String(data.proposalId || ""),
						workspaceRoot: root,
						targets: locations,
						workflow,
					}),
				);
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		// ITEM-138 (AC3): only `letra init` creates a workspace. The board no longer writes
		// ~/.letra/workspaces/<x> nor a folder elsewhere; it answers with the command to run.
		if (path === "/api/workflow/setup" && method === "POST") {
			try {
				const data = await readJson<Record<string, unknown>>(req);
				const command = initCommandFor(data);
				sendJson(res, 409, {
					code: WORKSPACE_INIT_REQUIRED,
					error: `O board não cria workspaces. Rode no terminal: ${command}`,
					command,
				});
			} catch (error) {
				sendBodyError(error, res);
			}
			return true;
		}
		if (path === "/api/harness/templates" && method === "GET") {
			sendJson(res, 200, templates(dependencies.loadHarness(workspaceRoot)));
			return true;
		}
		if (path === "/api/harness/roles" && method === "GET") {
			const harness = dependencies.loadHarness(workspaceRoot);
			const roles = harness
				? Object.values(harness.roles).map((r) => ({
						id: r.id,
						label: r.label,
						description: r.description || "",
						allowedStages: r.allowedStages || [],
						capabilities: r.capabilities || [],
					}))
				: [];
			sendJson(res, 200, roles);
			return true;
		}
		if (path === "/api/fs/dirs" && method === "GET") {
			const dirPath = url.searchParams.get("path") || process.cwd();
			try {
				const dirs = readdirSync(dirPath, { withFileTypes: true })
					.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
					.map((entry) => ({
						name: entry.name,
						path: join(dirPath, entry.name).replace(/\\\\/g, "/"),
					}))
					.sort((a, b) => a.name.localeCompare(b.name));
				sendJson(res, 200, { path: dirPath, dirs });
			} catch {
				sendJson(res, 200, { path: dirPath, dirs: [], error: "Could not read directory" });
			}
			return true;
		}
		return false;
	};
}
