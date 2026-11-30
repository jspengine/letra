import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWorkflow, type Workflow } from "../../commands/flow-init.js";
import {
	cleanupLegacyWorkspaces,
	legacyWorkspace,
} from "../../security/legacy-snapshot-fixture.js";
import { createRequestContext } from "../request-context.js";
import { createSecurityReviewRoutes } from "./security-review-routes.js";
import { createWorkflowRoutes, type WorkflowRouteDependencies } from "./workflow-routes.js";

afterEach(() => cleanupLegacyWorkspaces());

function call(
	route: ReturnType<typeof createSecurityReviewRoutes>,
	root: string,
	dataDir: string,
	path: string,
	workflow?: Workflow | null,
) {
	const req = Readable.from([]) as IncomingMessage;
	req.method = "GET";
	const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
	const context = createRequestContext(req, res, new URL(`http://localhost${path}`), {
		workspaceRoot: root,
		workspaceDir: dataDir,
		workflow: workflow ?? null,
	});
	return Promise.resolve(route(context)).then((handled) => {
		const end = res.end as unknown as { mock: { calls: unknown[][] } };
		const status = (res.writeHead as unknown as { mock: { calls: unknown[][] } }).mock
			.calls[0]?.[0];
		return {
			handled,
			status,
			// biome-ignore lint/suspicious/noExplicitAny: the tests read arbitrary response fields.
			body: JSON.parse(String(end.mock.calls[0]?.[0] ?? "null")) as any,
		};
	});
}

describe("AC7: the board and the route read the snapshots through their references", () => {
	it("GET /api/items/:id/security-review returns the report read from the file the item references", async () => {
		const ws = legacyWorkspace();
		const workflow = loadWorkflow(ws.root);
		const route = createSecurityReviewRoutes();
		const answer = await call(
			route,
			ws.root,
			ws.dataDir,
			"/api/items/ITEM-93/security-review",
			workflow,
		);
		expect(answer.status).toBe(200);
		expect(answer.body).toMatchObject({
			schemaVersion: "1",
			decision: "clear",
			reasonCode: "SECURITY_SCOPED_CLEAR",
		});
		const stored = JSON.parse(
			readFileSync(join(ws.dataDir, "reports", "security", "ITEM-93.json"), "utf8"),
		);
		expect(answer.body).toEqual(stored);
	});

	it("does not serve a report whose file no longer matches the reference hash", async () => {
		const ws = legacyWorkspace();
		loadWorkflow(ws.root);
		const file = join(ws.dataDir, "reports", "security", "ITEM-93.json");
		const forged = JSON.parse(readFileSync(file, "utf8"));
		forged.decision = "blocked";
		writeFileSync(file, JSON.stringify(forged, null, 2), "utf8");
		const answer = await call(
			createSecurityReviewRoutes(),
			ws.root,
			ws.dataDir,
			"/api/items/ITEM-93/security-review",
		);
		expect(answer.body).toEqual({ reasonCode: "SECURITY_REVIEW_REQUIRED", itemId: "ITEM-93" });
	});

	it("answers SECURITY_REVIEW_REQUIRED when the report file was deleted", async () => {
		const ws = legacyWorkspace();
		loadWorkflow(ws.root);
		rmSync(join(ws.dataDir, "reports", "security", "ITEM-93.json"));
		const answer = await call(
			createSecurityReviewRoutes(),
			ws.root,
			ws.dataDir,
			"/api/items/ITEM-93/security-review",
		);
		expect(answer.body).toEqual({ reasonCode: "SECURITY_REVIEW_REQUIRED", itemId: "ITEM-93" });
	});

	it("GET /api/workflow carries only the references, never the snapshots", async () => {
		const ws = legacyWorkspace();
		const workflow = loadWorkflow(ws.root);
		const route = createWorkflowRoutes({
			updateWorkflowConfig: vi.fn(),
			resolveActiveFlow: vi.fn(),
			broadcast: vi.fn(),
		} as unknown as WorkflowRouteDependencies);
		const answer = await call(route as never, ws.root, ws.dataDir, "/api/workflow", workflow);
		const item = answer.body.items.find(
			(candidate: { id: string }) => candidate.id === "ITEM-93",
		);
		expect(item).not.toHaveProperty("securityBaseline");
		expect(item).not.toHaveProperty("securityReview");
		expect(item.securityBaselineRef).toMatchObject({
			path: "reports/security/ITEM-93.baseline.json",
			complete: true,
		});
		expect(item.securityReviewRef).toMatchObject({
			path: "reports/security/ITEM-93.json",
			decision: "clear",
		});
		expect(JSON.stringify(answer.body).length).toBeLessThan(10_000);
	});
});
