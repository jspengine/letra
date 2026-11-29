import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { UpdateWorkflowConfigOptions, Workflow } from "../../commands/flow-init.js";
import { createRequestContext } from "../request-context.js";
import { createSpecRoutes, type SpecRouteDependencies } from "./spec-routes.js";

function workflow(): Workflow {
	return {
		version: "1.0",
		name: "Test",
		createdAt: "2026-07-01T00:00:00.000Z",
		updatedAt: "2026-07-01T00:00:00.000Z",
		stages: [],
		items: [],
		tools: [],
	};
}

function request(method: string, body = ""): IncomingMessage {
	const req = Readable.from(body ? [body] : []) as IncomingMessage;
	req.method = method;
	return req;
}

function response() {
	return { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
}

function dependencies() {
	const writeSpec = vi.fn();
	// Stands in for the workflow re-read under the lock (ITEM-79).
	const stored = workflow();
	const updateWorkflowConfig = vi.fn(
		async (_root: string, options: UpdateWorkflowConfigOptions) => {
			options.mutate(stored);
			return { ok: true as const, workflow: stored, filesUpdated: [] };
		},
	);
	return {
		deps: {
			loadResolvedSpecs: vi.fn().mockReturnValue([]),
			writeSpec,
			clearSpec: vi.fn(),
			validateSpec: vi.fn().mockReturnValue({ id: "auth", issues: [], valid: true }),
			updateWorkflowConfig,
			broadcast: vi.fn(),
		} as unknown as SpecRouteDependencies,
		writeSpec,
		updateWorkflowConfig,
		stored,
	};
}

describe("spec routes", () => {
	it("ITEM-79: PUT writes only the spec file, not the workflow", async () => {
		const { deps, writeSpec, updateWorkflowConfig } = dependencies();
		const context = createRequestContext(
			request("PUT", '{"content":"# Spec v2"}'),
			response(),
			new URL("http://localhost/api/specs/auth"),
			{
				workspaceRoot: "C:\\workspace",
				workspaceDir: "C:\\workspace\\.letra",
				workflow: workflow(),
			},
		);

		await expect(createSpecRoutes(deps)(context)).resolves.toBe(true);
		expect(writeSpec).toHaveBeenCalledWith("C:\\workspace\\.letra", "auth", "# Spec v2");
		expect(updateWorkflowConfig).not.toHaveBeenCalled();
	});

	it("writes spec content and workflow links through explicit gateways", async () => {
		const { deps, writeSpec, updateWorkflowConfig, stored } = dependencies();
		const res = response();
		const context = createRequestContext(
			request("POST", '{"id":"auth","content":"# Spec"}'),
			res,
			new URL("http://localhost/api/specs"),
			{
				workspaceRoot: "C:\\workspace",
				workspaceDir: "C:\\workspace\\.letra",
				workflow: workflow(),
			},
		);

		await expect(createSpecRoutes(deps)(context)).resolves.toBe(true);
		expect(writeSpec).toHaveBeenCalledWith("C:\\workspace\\.letra", "auth", "# Spec");
		expect(updateWorkflowConfig).toHaveBeenCalledWith(
			"C:\\workspace",
			expect.objectContaining({ source: "web-ui" }),
		);
		expect(stored.specLinks).toEqual({ auth: { path: "specs/auth/spec.md" } });
	});

	it("delegates validation to the spec service", async () => {
		const { deps } = dependencies();
		const res = response();
		const context = createRequestContext(
			request("POST"),
			res,
			new URL("http://localhost/api/specs/auth/validate"),
			{
				workspaceRoot: "C:\\workspace",
				workspaceDir: "C:\\workspace\\.letra",
				workflow: null,
			},
		);

		await expect(createSpecRoutes(deps)(context)).resolves.toBe(true);
		expect(deps.validateSpec).toHaveBeenCalledWith("C:\\workspace\\.letra", "auth");
		expect(res.end).toHaveBeenCalledWith('{"id":"auth","issues":[],"valid":true}');
	});
});
