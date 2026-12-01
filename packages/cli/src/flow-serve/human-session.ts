import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { userInfo } from "node:os";
import { resolveLocalIdentity } from "../identity/service.js";

const COOKIE_NAME = "letra_human_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
/** ITEM-9: a login link is valid for ten minutes and for one use. */
export const LOGIN_TOKEN_TTL_MS = 10 * 60 * 1000;
const LOGIN_TOKEN_PARAM = "token";

interface HumanSession {
	actor: string;
	expiresAt: number;
}

function cookieValue(req: IncomingMessage, name: string): string | null {
	for (const part of (req.headers.cookie ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) return value.join("=") || null;
	}
	return null;
}

function hashToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function sameOrigin(req: IncomingMessage): boolean {
	const origin = req.headers.origin;
	const host = req.headers.host;
	if (!origin || !host) return false;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

export class HumanSessionGateway {
	private readonly secret = randomBytes(32);
	private readonly sessions = new Map<string, HumanSession>();
	/**
	 * ITEM-62: the board can switch workspaces after it starts. The session
	 * proves a human browser on this machine; the identity it acts as is the
	 * one of the workspace active at request time, not the one active when the
	 * session was issued.
	 */
	private readonly workspaceRoot: () => string;
	/**
	 * ITEM-9: login tokens, kept only as hashes in memory. A token is the proof
	 * that whoever opens the board saw the terminal where the server was started.
	 */
	private readonly loginTokens = new Map<string, number>();
	private readonly now: () => number;

	constructor(workspaceRoot: string | (() => string), options: { now?: () => number } = {}) {
		this.workspaceRoot = typeof workspaceRoot === "function" ? workspaceRoot : () => workspaceRoot;
		this.now = options.now ?? Date.now;
	}

	/**
	 * A fresh single-use token. It is only ever returned to the caller (the
	 * server prints it on its own terminal); it is never logged or stored in
	 * clear.
	 */
	issueLoginToken(): string {
		const now = this.now();
		for (const [hash, expiresAt] of this.loginTokens) if (expiresAt <= now) this.loginTokens.delete(hash);
		const token = randomBytes(32).toString("base64url");
		this.loginTokens.set(hashToken(token), now + LOGIN_TOKEN_TTL_MS);
		return token;
	}

	/** Consumes the token: true once, only while it is live. */
	private redeemLoginToken(token: string): boolean {
		const hash = hashToken(token);
		const expiresAt = this.loginTokens.get(hash);
		this.loginTokens.delete(hash);
		return expiresAt !== undefined && expiresAt > this.now();
	}

	/** The human identity the board acts as right now. */
	currentActor(): string {
		return resolveLocalIdentity(this.workspaceRoot()).id;
	}

	/**
	 * ITEM-9: a session is issued only to whoever presents a live login token,
	 * the one the server printed on its own terminal. Opening the page, with or
	 * without a browser, no longer hands out a cookie. A valid token is consumed,
	 * the cookie is set and the browser is redirected to the same page without
	 * the token in its URL. Returns true when it answered the request itself.
	 */
	establishNavigationSession(req: IncomingMessage, res: ServerResponse): boolean {
		if (req.method !== "GET" || req.url?.startsWith("/api/")) return false;
		const url = new URL(req.url ?? "/", "http://localhost");
		const token = url.searchParams.get(LOGIN_TOKEN_PARAM);
		if (token === null) return false;
		if (!this.redeemLoginToken(token)) return false;
		const username = userInfo().username.trim();
		if (!username) return false;
		const sessionId = randomBytes(32).toString("base64url");
		this.sessions.set(sessionId, { actor: this.currentActor(), expiresAt: this.now() + SESSION_TTL_MS });
		const signature = this.sign(sessionId);
		url.searchParams.delete(LOGIN_TOKEN_PARAM);
		res.statusCode = 302;
		res.setHeader("Set-Cookie", `${COOKIE_NAME}=${sessionId}.${signature}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`);
		res.setHeader("Location", `${url.pathname}${url.search}`);
		res.setHeader("Cache-Control", "no-store");
		res.end();
		return true;
	}

	resolveHumanActor(req: IncomingMessage): string | null {
		if (!sameOrigin(req)) return null;
		return this.sessionFor(cookieValue(req, COOKIE_NAME)) ? this.currentActor() : null;
	}

	/** The live session this server issued for the token, if any. */
	private sessionFor(token: string | null): HumanSession | null {
		if (!token) return null;
		const separator = token.lastIndexOf(".");
		if (separator < 1) return null;
		const sessionId = token.slice(0, separator);
		const signature = token.slice(separator + 1);
		if (!this.validSignature(sessionId, signature)) return null;
		const session = this.sessions.get(sessionId);
		if (!session || session.expiresAt <= this.now()) {
			this.sessions.delete(sessionId);
			return null;
		}
		return session;
	}

	private sign(sessionId: string): string {
		return createHmac("sha256", this.secret).update(sessionId).digest("base64url");
	}

	private validSignature(sessionId: string, signature: string): boolean {
		const expected = Buffer.from(this.sign(sessionId));
		const actual = Buffer.from(signature);
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	}
}
