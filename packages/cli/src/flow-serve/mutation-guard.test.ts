import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HumanSessionGateway } from "./human-session.js";
import { createMutationGuard } from "./mutation-guard.js";
import { createRequestContext } from "./request-context.js";
import { fixtureDir } from "../test/workspace-fixture.js";

const HOST = "127.0.0.1:3000";

function request(
	method: string,
	path: string,
	headers: Record<string, string> = {},
): IncomingMessage {
	return { method, url: path, headers: { host: HOST, ...headers } } as unknown as IncomingMessage;
}

function response() {
	return { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() } as unknown as ServerResponse;
}

function context(req: IncomingMessage, res: ServerResponse) {
	return createRequestContext(req, res, new URL(`http://${HOST}${req.url}`), {
		workspaceRoot: "/tmp/ws",
		workspaceDir: "/tmp/ws",
		workflow: null,
	});
}

describe("mutation guard (ITEM-11 AC5)", () => {
	const workspaceRoot = join(tmpdir(), `letra-mutation-guard-${Date.now()}`);
	let gateway: HumanSessionGateway;
	let cookie: string;

	beforeAll(() => {
		mkdirSync(workspaceRoot, { recursive: true });
		writeFileSync(join(fixtureDir(workspaceRoot), "workflow.json"), "{}", "utf8");
		gateway = new HumanSessionGateway(workspaceRoot);
		const navigation = response();
		gateway.establishNavigationSession(request("GET", `/?token=${gateway.issueLoginToken()}`), navigation);
		cookie = (vi.mocked(navigation.setHeader).mock.calls[0][1] as string).split(";")[0];
	});
	afterAll(() => rmSync(workspaceRoot, { recursive: true, force: true }));

	const guard = () => createMutationGuard((req) => gateway.resolveHumanActor(req));

	const mutations: Array<[string, string]> = [
		["PATCH", "/api/workflow"],
		["PATCH", "/api/workflow/adapters"],
		["POST", "/api/workflow/locations"],
		["PATCH", "/api/workflow/locations/loc-1"],
		["DELETE", "/api/workflow/locations/loc-1"],
		["POST", "/api/specs"],
		["POST", "/api/workspace/switch"],
		["POST", "/api/move"],
		["POST", "/api/items"],
	];

	it("refuses every mutation without the server's human session", async () => {
		for (const [method, path] of mutations) {
			const res = response();
			expect(await guard()(context(request(method, path), res))).toBe(true);
			expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
			expect(String(vi.mocked(res.end).mock.calls[0][0])).toContain(
				"HUMAN_CONFIRMATION_REQUIRED",
			);
		}
	});

	it("tells the refused caller how to get a session (ITEM-9)", async () => {
		const res = response();
		expect(await guard()(context(request("POST", "/api/items/ITEM-1/gate-decisions"), res))).toBe(true);
		const body = JSON.parse(String(vi.mocked(res.end).mock.calls[0][0]));
		expect(body.error).toBe("HUMAN_CONFIRMATION_REQUIRED");
		expect(body.humanRequired).toBe(true);
		expect(body.message).toContain("letra flow serve");
		expect(body.message).toContain("link");
	});

	it("refuses a valid session cookie sent from another origin", async () => {
		const res = response();
		const req = request("PATCH", "/api/workflow", { origin: "https://evil.example", cookie });
		expect(await guard()(context(req, res))).toBe(true);
		expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
	});

	it("lets a same-origin mutation with the server's session reach the routes", async () => {
		for (const [method, path] of mutations) {
			const res = response();
			const req = request(method, path, { origin: `http://${HOST}`, cookie });
			expect(await guard()(context(req, res))).toBe(false);
			expect(res.writeHead).not.toHaveBeenCalled();
		}
	});

	it("never blocks reads, and ignores paths outside the API", async () => {
		for (const [method, path] of [
			["GET", "/api/workflow"],
			["HEAD", "/api/workflow"],
			["OPTIONS", "/api/workflow"],
			["POST", "/"],
			["GET", "/events"],
		]) {
			const res = response();
			expect(await guard()(context(request(method, path), res))).toBe(false);
			expect(res.writeHead).not.toHaveBeenCalled();
		}
	});
});
