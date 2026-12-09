import { request } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FlowServer } from "../commands/flow-serve.js";
import { hostName, isLoopbackHost } from "./host-guard.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

describe("loopback Host check", () => {
	it("accepts loopback names on any port, with or without brackets and case", () => {
		for (const host of [
			"127.0.0.1:3000",
			"localhost:5173",
			"LOCALHOST:3000",
			"[::1]:3000",
			"localhost",
			"127.0.0.1",
		]) {
			expect(isLoopbackHost(host), host).toBe(true);
		}
	});

	it("refuses any other name, including ones that only look local", () => {
		for (const host of [
			"evil.example:3000",
			"127.0.0.1.evil.example:3000",
			"localhost.evil.example",
			"evillocalhost:3000",
			"192.168.0.10:3000",
			"0.0.0.0:3000",
			"[::ffff:127.0.0.1]:3000",
			"",
			undefined,
		]) {
			expect(isLoopbackHost(host), String(host)).toBe(false);
		}
	});

	it("extracts the host name from a Host header", () => {
		expect(hostName("[::1]:3000")).toBe("::1");
		expect(hostName("Example.COM:80")).toBe("example.com");
		expect(hostName("localhost")).toBe("localhost");
	});
});

/** A real request to the running board, with the headers a browser would send. */
function send(port: number, path: string, headers: Record<string, string>, method = "GET") {
	return new Promise<{ status: number; body: string; setCookie: string[] }>((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () =>
				resolve({
					status: res.statusCode ?? 0,
					body,
					setCookie: res.headers["set-cookie"] ?? [],
				}),
			);
		});
		req.on("error", reject);
		if (method !== "GET") req.end(JSON.stringify({ name: "rebound" }));
		else req.end();
	});
}

describe("board refuses DNS-rebound requests", () => {
	const port = 3990 + Math.floor(Math.random() * 9);
	let root: string;
	let server: FlowServer;

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "letra-host-guard-"));
		useWorkspaceFixture(root);
		writeFileSync(
			join(fixtureDir(root), "workflow.json"),
			JSON.stringify({
				version: "1.0",
				name: "Host guard",
				stages: [{ id: "backlog", name: "Backlog", order: 0 }],
				items: [],
			}),
		);
		server = new FlowServer(root, port);
		await server.start();
	});

	afterAll(() => {
		server.stop();
		rmSync(root, { recursive: true, force: true });
	});

	it("refuses navigation from a rebound name without issuing a session cookie", async () => {
		const response = await send(port, "/", { Host: `evil.example:${port}` });
		expect(response.status).toBe(403);
		expect(response.body).toContain("HOST_NOT_ALLOWED");
		expect(response.setCookie).toEqual([]);
	});

	it("refuses a same-origin mutation from a rebound name, even with a session cookie", async () => {
		const link = new URL(server.loginLink());
		const local = await send(port, `${link.pathname}${link.search}`, { Host: `127.0.0.1:${port}` });
		const cookie = local.setCookie[0]?.split(";")[0] ?? "";
		expect(cookie).toContain("letra_human_session=");
		const rebound = await send(
			port,
			"/api/workflow",
			{
				Host: `evil.example:${port}`,
				Origin: `http://evil.example:${port}`,
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			"PATCH",
		);
		expect(rebound.status).toBe(403);
		expect(rebound.body).toContain("HOST_NOT_ALLOWED");
	});

	it("still serves the board and its API on a loopback name", async () => {
		const response = await send(port, "/api/workflow", { Host: `localhost:${port}` });
		expect(response.status).toBe(200);
	});
});
