/**
 * ITEM-164 AC4: the rules of the `letra-aceite` check, with synthetic proofs.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	type AcceptanceClaim,
	type AcceptanceProof,
	PROOF_MARKER,
	canonicalClaim,
	itemOfPullRequest,
	keyIdOf,
	proofComment,
	proofsInComments,
	verifyAcceptance,
} from "./proof.js";

function keyPair() {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	return { privateKey, pem, keyId: keyIdOf(pem) };
}

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const human = keyPair();
const keys = new Map([[human.keyId, human.pem]]);
const state = { repo: "dono/repo", pr: 7, headSha: HEAD, item: "ITEM-164" };

function proof(overrides: Partial<AcceptanceClaim> = {}, signer = human): AcceptanceProof {
	const claim: AcceptanceClaim = {
		v: 1,
		kind: "accept",
		repo: "dono/repo",
		pr: 7,
		headSha: HEAD,
		item: "ITEM-164",
		reason: null,
		actor: "human:local:1",
		issuedAt: "2026-12-19T15:00:00.000Z",
		keyId: signer.keyId,
		...overrides,
	};
	return {
		...claim,
		signature: sign(null, canonicalClaim(claim), signer.privateKey).toString("base64url"),
	};
}

describe("verifyAcceptance", () => {
	it("is green with a valid proof for the current commit and the PR's item", () => {
		const verdict = verifyAcceptance(state, [proof()], keys);
		expect(verdict.ok).toBe(true);
		expect(verdict.summary).toContain("ITEM-164 aceito");
	});

	it("is red with no proof, and says what to run", () => {
		const verdict = verifyAcceptance(state, [], keys);
		expect(verdict.ok).toBe(false);
		expect(verdict.summary).toContain("letra pr accept 7");
	});

	it("is red with no proof and no item, and says how to name one or waive", () => {
		const verdict = verifyAcceptance({ ...state, item: null }, [], keys);
		expect(verdict.ok).toBe(false);
		expect(verdict.summary).toContain("Letra: ITEM-<n>");
		expect(verdict.summary).toContain("letra pr waive 7");
	});

	it.for([
		["a field changed after signing", { ...proof(), item: "ITEM-999" }, "assinatura inválida"],
		[
			"a signature of other bytes",
			{ ...proof(), signature: proof({ pr: 8 }).signature },
			"assinatura inválida",
		],
		["a garbled signature", { ...proof(), signature: "x" }, "assinatura inválida"],
		[
			"a key not in the repository",
			proof({}, keyPair()),
			"não está em .github/letra-aceite/chaves/",
		],
		[
			"an older commit (new push after the approval)",
			proof({ headSha: OTHER }),
			"aprove de novo depois do push",
		],
		["another item", proof({ item: "ITEM-1" }), "aceita ITEM-1, e o PR é de ITEM-164"],
		["another pull request", proof({ pr: 8 }), "é do PR #8"],
		["another repository", proof({ repo: "outro/repo" }), "é do repositório outro/repo"],
		[
			"a waiver without a reason",
			proof({ kind: "waive", item: null, reason: "  " }),
			"dispensa sem motivo",
		],
	] as const)("is red for %s, with the reason", ([, bad, reason]) => {
		const verdict = verifyAcceptance(state, [bad as AcceptanceProof], keys);
		expect(verdict.ok).toBe(false);
		expect(verdict.rejected.join("\n")).toContain(reason);
	});

	it("does not accept an item proof on a PR that names no item", () => {
		const verdict = verifyAcceptance({ ...state, item: null }, [proof()], keys);
		expect(verdict.ok).toBe(false);
		expect(verdict.rejected[0]).toContain("o PR não indica item do Letra");
	});

	it("is green with a signed waiver with a reason, whatever the PR's item", () => {
		const waiver = proof({ kind: "waive", item: null, reason: "release 0.16.2" });
		expect(verifyAcceptance({ ...state, item: null }, [waiver], keys).ok).toBe(true);
		expect(verifyAcceptance(state, [waiver], keys).ok).toBe(true);
	});

	it("is green when one of several proofs is valid, and lists why the others were not", () => {
		const verdict = verifyAcceptance(state, [proof({ headSha: OTHER }), proof()], keys);
		expect(verdict.ok).toBe(true);
		expect(verdict.rejected).toHaveLength(1);
	});
});

describe("proof comments", () => {
	it("round-trips a proof through the comment, and ignores comments without the marker", () => {
		const good = proof();
		const copied = proofComment(good).replace(PROOF_MARKER, "");
		const found = proofsInComments([
			proofComment(good),
			copied,
			"LGTM",
			`${PROOF_MARKER}\n\`\`\`json\n{not json\n\`\`\``,
		]);
		expect(found).toEqual([good]);
		expect(verifyAcceptance(state, found, keys).ok).toBe(true);
	});

	it("ignores a marked comment whose JSON is not a proof", () => {
		const body = `${PROOF_MARKER}\n\`\`\`json\n${JSON.stringify({ ...proof(), pr: "7" })}\n\`\`\``;
		expect(proofsInComments([body])).toEqual([]);
	});
});

describe("itemOfPullRequest", () => {
	it.for([
		["Resumo\n\nLetra: ITEM-164\n", "outro", "ITEM-164"],
		["letra:   ITEM-12  ", "feat/item-164-x", "ITEM-12"],
		["", "feat/item-164-github-acceptance", "ITEM-164"],
		[null, "item-9", "ITEM-9"],
		["Veja ITEM-164 no texto", "chore/release-0.16.2", null],
		["", "feat/problem-164", null],
	] as const)("body %j, branch %s → %s", ([body, branch, item]) => {
		expect(itemOfPullRequest(body, branch)).toBe(item);
	});
});
