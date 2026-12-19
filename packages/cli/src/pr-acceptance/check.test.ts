/**
 * ITEM-164 AC4: the Action's run, against a fake GitHub API: which key files count,
 * and the commit status it sets on the PR's head commit.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { STATUS_CONTEXT, loadKeys, runCheck } from "./check.ts";
import { type AcceptanceClaim, canonicalClaim, keyIdOf, proofComment } from "./proof.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function keysDir(): {
	dir: string;
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
	keyId: string;
} {
	const dir = mkdtempSync(join(tmpdir(), "letra-aceite-keys-"));
	dirs.push(dir);
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const keyId = keyIdOf(pem);
	writeFileSync(join(dir, `${keyId}.pub`), pem);
	return { dir, privateKey, keyId };
}

const HEAD = "c".repeat(40);

function comment(
	keyId: string,
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
	headSha = HEAD,
): string {
	const claim: AcceptanceClaim = {
		v: 1,
		kind: "accept",
		repo: "dono/repo",
		pr: 3,
		headSha,
		item: "ITEM-164",
		reason: null,
		actor: "human:local:1",
		issuedAt: "2026-12-19T15:00:00.000Z",
		keyId,
	};
	return proofComment({
		...claim,
		signature: sign(null, canonicalClaim(claim), privateKey).toString("base64url"),
	});
}

function fakeGitHub(comments: string[], body = "Letra: ITEM-164") {
	const statuses: {
		path: string;
		payload: { state: string; context: string; description: string };
	}[] = [];
	const auth: string[] = [];
	const fetcher = (async (url: string, init?: RequestInit) => {
		const path = new URL(url).pathname + new URL(url).search;
		auth.push(String((init?.headers as Record<string, string>).authorization));
		if (path === "/repos/dono/repo/pulls/3")
			return Response.json({ head: { sha: HEAD, ref: "feat/x" }, body });
		if (path.startsWith("/repos/dono/repo/issues/3/comments"))
			return Response.json(path.includes("page=1") ? comments.map((c) => ({ body: c })) : []);
		if (path.startsWith("/repos/dono/repo/statuses/") && init?.method === "POST") {
			statuses.push({ path, payload: JSON.parse(String(init.body)) });
			return Response.json({}, { status: 201 });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	return { fetcher, statuses, auth };
}

describe("runCheck", () => {
	it("sets letra-aceite to success on the head commit with a valid proof", async () => {
		const { dir, privateKey, keyId } = keysDir();
		const gh = fakeGitHub([comment(keyId, privateKey)]);
		const result = await runCheck({
			repo: "dono/repo",
			pr: 3,
			token: "t",
			keysDir: dir,
			fetch: gh.fetcher,
		});
		expect(result.ok).toBe(true);
		expect(gh.statuses).toEqual([
			{
				path: `/repos/dono/repo/statuses/${HEAD}`,
				payload: expect.objectContaining({ state: "success", context: STATUS_CONTEXT }),
			},
		]);
		expect(new Set(gh.auth)).toEqual(new Set(["Bearer t"]));
	});

	it("sets failure when the proof is for an older commit", async () => {
		const { dir, privateKey, keyId } = keysDir();
		const gh = fakeGitHub([comment(keyId, privateKey, "d".repeat(40))]);
		const result = await runCheck({
			repo: "dono/repo",
			pr: 3,
			token: "t",
			keysDir: dir,
			fetch: gh.fetcher,
		});
		expect(result.ok).toBe(false);
		expect(gh.statuses[0]?.payload.state).toBe("failure");
		expect(gh.statuses[0]?.payload.description.length).toBeLessThanOrEqual(140);
	});

	it("sets failure with no keys folder: nothing is trusted", async () => {
		const { privateKey, keyId } = keysDir();
		const gh = fakeGitHub([comment(keyId, privateKey)]);
		const result = await runCheck({
			repo: "dono/repo",
			pr: 3,
			token: "t",
			keysDir: join(tmpdir(), "letra-aceite-sem-chaves"),
			fetch: gh.fetcher,
		});
		expect(result.ok).toBe(false);
		expect(gh.statuses[0]?.payload.state).toBe("failure");
	});
});

describe("loadKeys", () => {
	it("trusts a key only under the file name of its own id", () => {
		const { dir, keyId } = keysDir();
		const other = generateKeyPairSync("ed25519")
			.publicKey.export({ type: "spki", format: "pem" })
			.toString();
		writeFileSync(join(dir, `${keyId.replace(/.$/, "0")}x.pub`), other);
		writeFileSync(join(dir, "lixo.pub"), "não é chave");
		writeFileSync(join(dir, "LEIA-ME.md"), "ignorado");
		const { keys, ignored } = loadKeys(dir);
		expect([...keys.keys()]).toEqual([keyId]);
		expect(ignored).toHaveLength(2);
	});
});
