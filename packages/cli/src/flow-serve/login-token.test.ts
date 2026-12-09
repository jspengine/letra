import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { FlowServer, boardLinkHost, flowServeAction, printNewLinkOnEnter } from "../commands/flow-serve.js";
import { isLoopbackAddress } from "./host-guard.js";
import { fixtureDir, useWorkspaceFixture } from "../test/workspace-fixture.js";

// ITEM-9 (spec sessao-humana-por-token-local): only whoever saw the terminal of
// the process that started the board gets a human session. The client here is
// a plain HTTP client, with no browser: the adversary of the spec.

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address() as AddressInfo;
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return port;
}

interface Reply {
	status: number;
	body: string;
	headers: Record<string, string | string[] | undefined>;
	cookie: string | undefined;
}

/** A raw request to the running board; the headers are whatever the caller writes. */
function send(
	port: number,
	path: string,
	headers: Record<string, string> = {},
	method = "GET",
	body?: string,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
			let text = "";
			res.on("data", (chunk) => {
				text += chunk;
			});
			res.on("end", () => {
				const setCookie = res.headers["set-cookie"] ?? [];
				resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers, cookie: setCookie[0]?.split(";")[0] });
			});
		});
		req.on("error", reject);
		req.end(body);
	});
}

/** The path and query of a login link, to open it as a client would. */
function pathOf(link: string): string {
	const url = new URL(link);
	return `${url.pathname}${url.search}`;
}

function tokenOf(link: string): string {
	return new URL(link).searchParams.get("token") ?? "";
}

function listFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? listFiles(path) : [path];
	});
}

describe("board login token (ITEM-9)", () => {
	let root: string;
	let port: number;
	let server: FlowServer;

	beforeAll(async () => {
		root = mkdtempSync(join(tmpdir(), "letra-login-token-"));
		useWorkspaceFixture(root);
		writeFileSync(
			join(fixtureDir(root), "workflow.json"),
			JSON.stringify({
				version: "1.0",
				name: "Login token",
				stages: [{ id: "backlog", name: "Backlog", order: 0 }],
				items: [{ id: "ITEM-1", description: "Item", stage: "backlog", createdAt: "2026-12-01T00:00:00.000Z" }],
			}),
		);
		port = await freePort();
		server = new FlowServer(root, port);
		await server.start();
	});

	afterAll(() => {
		server.stop();
		rmSync(root, { recursive: true, force: true });
	});

	const workflowBytes = () => readFileSync(join(fixtureDir(root), "workflow.json"), "utf8");

	describe("AC1 — opening the page is not enough", () => {
		it("serves the page without a cookie when there is no token", async () => {
			const reply = await send(port, "/");
			expect(reply.cookie).toBeUndefined();
			expect(reply.status).not.toBe(403);
		});

		it("serves the page without a cookie for an invalid token", async () => {
			const reply = await send(port, "/?token=nao-e-o-token");
			expect(reply.cookie).toBeUndefined();
			expect(reply.headers.location).toBeUndefined();
		});
	});

	describe("AC2 — a valid token", () => {
		it("sets the cookie and redirects to the page without the token; a second use gets nothing", async () => {
			const link = server.loginLink();
			const first = await send(port, pathOf(link));
			expect(first.status).toBe(302);
			expect(first.cookie).toContain("letra_human_session=");
			expect(first.headers.location).toBe("/");
			expect(String(first.headers.location)).not.toContain(tokenOf(link));

			const second = await send(port, pathOf(link));
			expect(second.cookie).toBeUndefined();
			expect(second.status).not.toBe(302);
		});
	});

	describe("AC3 — Enter in the terminal prints a new link", () => {
		it("prints a different, working link for every line typed, and stops when closed", async () => {
			const printed: string[] = [];
			const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(" ")));
			const input = new PassThrough();
			try {
				const handle = await printNewLinkOnEnter(input, () => server.loginLink());
				input.write("\n");
				input.write("\n");
				await new Promise((resolve) => setTimeout(resolve, 20));
				const links = printed.map((line) => line.match(/http:\/\/\S+/)?.[0]).filter((link): link is string => Boolean(link));
				expect(links).toHaveLength(2);
				expect(tokenOf(links[0])).not.toBe(tokenOf(links[1]));
				for (const link of links) expect((await send(port, pathOf(link))).cookie).toContain("letra_human_session=");

				handle.close();
				input.write("\n");
				await new Promise((resolve) => setTimeout(resolve, 20));
				expect(printed.filter((line) => line.includes("http://"))).toHaveLength(2);
			} finally {
				spy.mockRestore();
			}
		});
	});

	describe("AC4 — the peer address", () => {
		const reply = () => {
			const res = { statusCode: 200, writeHead: vi.fn(), setHeader: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
			return res;
		};
		const fakeRequest = (remoteAddress: string | undefined, url = "/api/workflow") =>
			({ method: "GET", url, headers: { host: `127.0.0.1:${port}` }, socket: { remoteAddress } }) as unknown as IncomingMessage;
		const handle = (req: IncomingMessage, res: ServerResponse) =>
			(server as unknown as { handleRequest: (r: IncomingMessage, s: ServerResponse) => Promise<void> }).handleRequest(req, res);

		it.each(["192.168.0.12", "10.0.0.5", "::ffff:192.168.0.12", "2001:db8::1", undefined])(
			"refuses %s with PEER_NOT_LOCAL, with no cookie and no route run",
			async (address) => {
				const res = reply();
				await handle(fakeRequest(address, `/?token=${tokenOf(server.loginLink())}`), res);
				expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
				expect(String(vi.mocked(res.end).mock.calls[0][0])).toContain("PEER_NOT_LOCAL");
				expect(res.setHeader).not.toHaveBeenCalled();
			},
		);

		it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1"])("accepts the loopback peer %s", (address) => {
			expect(isLoopbackAddress(address)).toBe(true);
		});

		it("accepts a real loopback connection", async () => {
			expect((await send(port, "/api/workflow")).status).toBe(200);
		});
	});

	describe("AC5 — an approval without a valid session is refused", () => {
		const approve = (headers: Record<string, string>) =>
			send(
				port,
				"/api/items/ITEM-1/gate-decisions",
				{ "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}`, ...headers },
				"POST",
				JSON.stringify({ decision: "approve" }),
			);

		const expectRefused = async (reply: Reply, before: string) => {
			expect(reply.status).toBe(403);
			const body = JSON.parse(reply.body);
			expect(body.error).toBe("HUMAN_CONFIRMATION_REQUIRED");
			expect(body.message).toContain("letra flow serve");
			expect(workflowBytes()).toBe(before);
			expect(workflowBytes()).not.toContain("gateDecisions");
		};

		it("refuses a client that only opened the page and forged the same Origin (the curl attack)", async () => {
			const before = workflowBytes();
			const page = await send(port, "/");
			expect(page.cookie).toBeUndefined();
			await expectRefused(await approve({}), before);
		});

		it("refuses a forged cookie", async () => {
			const before = workflowBytes();
			await expectRefused(await approve({ Cookie: "letra_human_session=forged.signature" }), before);
		});

		it("refuses a cookie issued by another server", async () => {
			const other = new FlowServer(root, await freePort());
			await other.start();
			try {
				const otherPort = other.getPort();
				const login = await send(otherPort, pathOf(other.loginLink()), { Host: `127.0.0.1:${otherPort}` });
				expect(login.cookie).toBeDefined();
				const before = workflowBytes();
				await expectRefused(await approve({ Cookie: login.cookie as string }), before);
			} finally {
				other.stop();
			}
		});

		it("refuses a real session sent with another Origin", async () => {
			const login = await send(port, pathOf(server.loginLink()));
			const before = workflowBytes();
			await expectRefused(await approve({ Cookie: login.cookie as string, Origin: "https://evil.example" }), before);
		});
	});

	describe("AC7 — the dev flow", () => {
		it("prints the link with localhost when the dev script asks for it", () => {
			expect(boardLinkHost({ LETRA_BOARD_LINK_HOST: "localhost" })).toBe("localhost");
			expect(boardLinkHost({})).toBe("127.0.0.1");
			expect(boardLinkHost({ LETRA_BOARD_LINK_HOST: "evil.example" })).toBe("127.0.0.1");
			expect(server.loginLink("localhost")).toMatch(new RegExp(`^http://localhost:${port}/\\?token=`));
		});

		it("accepts the cookie behind the Vite proxy, which keeps Host and Origin on port 5173", async () => {
			const login = await send(port, pathOf(server.loginLink("localhost")), { Host: `localhost:${port}` });
			expect(login.cookie).toContain("letra_human_session=");
			const proxied = await send(
				port,
				"/api/workflow",
				{ Host: "localhost:5173", Origin: "http://localhost:5173", Cookie: login.cookie as string, "Content-Type": "application/json" },
				"PATCH",
				JSON.stringify({ name: "via proxy" }),
			);
			expect(proxied.status).not.toBe(403);
		});

		it("is wired in the dev script", () => {
			const script = readFileSync(join(__dirname, "..", "..", "..", "..", "scripts", "dev.mjs"), "utf8");
			expect(script).toContain('LETRA_BOARD_LINK_HOST: "localhost"');
		});
	});

	describe("AC8 — the token does not leak", () => {
		it("appears in no file of the workspace, no log line and no error body", async () => {
			const logs: string[] = [];
			const spies = (["log", "error", "warn", "info"] as const).map((level) =>
				vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" "))),
			);
			try {
				const link = server.loginLink();
				const token = tokenOf(link);
				const login = await send(port, pathOf(link));
				const reuse = await send(port, pathOf(link));
				const refusal = await send(
					port,
					"/api/items/ITEM-1/gate-decisions",
					{ "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
					"POST",
					JSON.stringify({ decision: "approve" }),
				);
				await send(port, "/api/items/ITEM-1/gate-decisions", { Cookie: login.cookie as string, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, "POST", JSON.stringify({ decision: "approve" }));

				for (const reply of [login, reuse, refusal]) {
					expect(reply.body).not.toContain(token);
					expect(JSON.stringify(reply.headers)).not.toContain(token);
				}
				expect(logs.join("\n")).not.toContain(token);
				for (const file of listFiles(root)) expect(readFileSync(file, "utf8")).not.toContain(token);
			} finally {
				for (const spy of spies) spy.mockRestore();
			}
		});
	});
});

describe("AC6 — an agent does not start the board (ITEM-9)", () => {
	const savedExit = process.exitCode;
	afterEach(() => {
		process.exitCode = savedExit;
		vi.restoreAllMocks();
	});

	it.each([{ CLAUDECODE: "1" }, { CODEX_SANDBOX: "seatbelt" }, { CURSOR_AGENT: "1" }, { AI_AGENT: "claude-code_2-1-330_agent" }])(
		"refuses with %o: exits with an error, listens nowhere and prints no token",
		async (env) => {
			const out: string[] = [];
			vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.map(String).join(" ")));
			const err = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void out.push(args.map(String).join(" ")));
			const port = await freePort();
			await flowServeAction(undefined, { port }, env);
			expect(process.exitCode).toBe(1);
			expect(err).toHaveBeenCalledOnce();
			expect(out.join("\n")).toContain("letra flow serve");
			expect(out.join("\n")).not.toContain("token=");
			// Nothing is listening on the port it would have used.
			await expect(send(port, "/")).rejects.toThrow();
		},
	);
});
