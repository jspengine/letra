import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HumanSessionGateway, LOGIN_TOKEN_TTL_MS } from "./human-session.js";
import { fixtureDir } from "../test/workspace-fixture.js";

function response(): ServerResponse {
	return { statusCode: 200, setHeader: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
}

function request(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
	return { method: "GET", url: "/", headers: { host: "127.0.0.1:3000" }, ...overrides } as IncomingMessage;
}

const base = { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" };

/** The header `name` set on a mocked response, if any. */
function headerOf(res: ServerResponse, name: string): string | undefined {
	return vi.mocked(res.setHeader).mock.calls.find(([key]) => key === name)?.[1] as string | undefined;
}

/** Opens the login link with `token`; the cookie it sets, if any. */
function open(gateway: HumanSessionGateway, token: string, path = "/") {
	const res = response();
	const handled = gateway.establishNavigationSession(request({ url: `${path}${path.includes("?") ? "&" : "?"}token=${token}` }), res);
	return { res, handled, cookie: headerOf(res, "Set-Cookie")?.split(";")[0] };
}

describe("HumanSessionGateway", () => {
	const workspaceRoot = join(tmpdir(), `letra-human-session-test-${Date.now()}`);
	beforeAll(() => {
		mkdirSync(workspaceRoot, { recursive: true });
		writeFileSync(join(fixtureDir(workspaceRoot), "workflow.json"), "{}", "utf8");
	});
	afterAll(() => rmSync(workspaceRoot, { recursive: true, force: true }));

	it("resolves a server-owned human identity from a signed same-origin session", () => {
		const gateway = new HumanSessionGateway(workspaceRoot);
		const { res, cookie } = open(gateway, gateway.issueLoginToken());
		const setCookie = headerOf(res, "Set-Cookie") as string;
		const actor = gateway.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie } }));
		expect(actor).toMatch(/^human:local:.+/);
		const identity = JSON.parse(readFileSync(join(fixtureDir(workspaceRoot), "identity", "local.json"), "utf8"));
		expect(actor).toBe(identity.id);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=Strict");
	});

	describe("ITEM-9 AC1 — opening the page is not enough", () => {
		it("issues no cookie to a plain navigation", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			const res = response();
			expect(gateway.establishNavigationSession(request(), res)).toBe(false);
			expect(res.setHeader).not.toHaveBeenCalled();
		});

		it("issues no cookie for an invalid token", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			gateway.issueLoginToken();
			const { handled, res } = open(gateway, "not-the-token");
			expect(handled).toBe(false);
			expect(res.setHeader).not.toHaveBeenCalled();
		});

		it("issues no cookie for an expired token", () => {
			let now = 1_000_000;
			const gateway = new HumanSessionGateway(workspaceRoot, { now: () => now });
			const token = gateway.issueLoginToken();
			now += LOGIN_TOKEN_TTL_MS + 1;
			const { handled, res } = open(gateway, token);
			expect(handled).toBe(false);
			expect(res.setHeader).not.toHaveBeenCalled();
		});

		it("issues no cookie for a token that was already used", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			const token = gateway.issueLoginToken();
			expect(open(gateway, token).cookie).toContain("letra_human_session=");
			const second = open(gateway, token);
			expect(second.handled).toBe(false);
			expect(second.res.setHeader).not.toHaveBeenCalled();
		});
	});

	describe("ITEM-9 AC2 — a valid token", () => {
		it("sets the cookie and redirects to the page without the token", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			const { res, handled, cookie } = open(gateway, gateway.issueLoginToken());
			expect(handled).toBe(true);
			expect(res.statusCode).toBe(302);
			expect(cookie).toContain("letra_human_session=");
			expect(headerOf(res, "Location")).toBe("/");
			expect(res.end).toHaveBeenCalledOnce();
		});

		it("keeps the rest of the query and never leaves the token in the Location", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			const token = gateway.issueLoginToken();
			const { res } = open(gateway, token, "/?workspace=abc");
			const location = headerOf(res, "Location") as string;
			expect(location).toBe("/?workspace=abc");
			expect(location).not.toContain(token);
		});
	});

	describe("ITEM-9 AC3 — validity and a new link", () => {
		it("accepts a token right up to the ten minutes and refuses it after", () => {
			let now = 5_000;
			const gateway = new HumanSessionGateway(workspaceRoot, { now: () => now });
			const early = gateway.issueLoginToken();
			now += LOGIN_TOKEN_TTL_MS - 1;
			expect(open(gateway, early).cookie).toBeDefined();
			const late = gateway.issueLoginToken();
			now += LOGIN_TOKEN_TTL_MS;
			expect(open(gateway, late).cookie).toBeUndefined();
		});

		it("a new link is another token that works, while the first is still valid", () => {
			const gateway = new HumanSessionGateway(workspaceRoot);
			const first = gateway.issueLoginToken();
			const second = gateway.issueLoginToken();
			expect(second).not.toBe(first);
			expect(open(gateway, second).cookie).toBeDefined();
			expect(open(gateway, first).cookie).toBeDefined();
		});
	});

	it("does not accept a cookie issued by a previous server (restart: new secret, empty sessions)", () => {
		const before = new HumanSessionGateway(workspaceRoot);
		const staleCookie = open(before, before.issueLoginToken()).cookie as string;

		const restarted = new HumanSessionGateway(workspaceRoot);
		expect(restarted.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie: staleCookie } }))).toBeNull();

		const fresh = open(restarted, restarted.issueLoginToken()).cookie as string;
		expect(fresh).not.toBe(staleCookie);
		expect(restarted.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie: fresh } }))).toMatch(/^human:local:.+/);
	});

	it("rejects forged, missing, and cross-origin sessions", () => {
		const gateway = new HumanSessionGateway(workspaceRoot);
		expect(gateway.resolveHumanActor(request({ method: "POST", headers: base }))).toBeNull();
		expect(gateway.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie: "letra_human_session=forged.signature" } }))).toBeNull();
		const { cookie } = open(gateway, gateway.issueLoginToken());
		expect(gateway.resolveHumanActor(request({ method: "POST", headers: { host: base.host, origin: "https://evil.example", cookie } }))).toBeNull();
	});

	it("refuses a session after its eight hours", () => {
		let now = 10_000;
		const gateway = new HumanSessionGateway(workspaceRoot, { now: () => now });
		const { cookie } = open(gateway, gateway.issueLoginToken());
		expect(gateway.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie } }))).toMatch(/^human:local:/);
		now += 8 * 60 * 60 * 1000 + 1;
		expect(gateway.resolveHumanActor(request({ method: "POST", headers: { ...base, cookie } }))).toBeNull();
	});
});
