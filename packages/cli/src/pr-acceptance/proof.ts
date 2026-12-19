/**
 * ITEM-164: the acceptance proof a human publishes on a pull request, and the rules
 * the GitHub check applies to it.
 *
 * A proof says: in this repository, this pull request, at this exact commit, was
 * accepted for this Letra item (or waived, with a reason), by this human, signed with
 * the workspace key. It is published as a PR comment; the check trusts the signature,
 * never who posted the comment. No path of the machine is in it.
 *
 * Pure: no I/O. The CLI command and the GitHub Action both use this module.
 */
import { createHash, createPublicKey, verify } from "node:crypto";

export const PROOF_MARKER = "<!-- letra-aceite:v1 -->";
const ITEM_ID = /^ITEM-\d+$/;
const SHA = /^[0-9a-f]{40}$/;

export interface AcceptanceClaim {
	v: 1;
	kind: "accept" | "waive";
	repo: string;
	pr: number;
	headSha: string;
	/** The Letra item accepted; null for a waiver. */
	item: string | null;
	/** Why a pull request with no item is let through; required for a waiver. */
	reason: string | null;
	actor: string;
	issuedAt: string;
	keyId: string;
}

export interface AcceptanceProof extends AcceptanceClaim {
	signature: string;
}

/** The bytes that are signed: the claim's fields in a fixed order, as JSON. */
export function canonicalClaim(claim: AcceptanceClaim): Buffer {
	const ordered = {
		v: claim.v,
		kind: claim.kind,
		repo: claim.repo,
		pr: claim.pr,
		headSha: claim.headSha,
		item: claim.item,
		reason: claim.reason,
		actor: claim.actor,
		issuedAt: claim.issuedAt,
		keyId: claim.keyId,
	};
	return Buffer.from(JSON.stringify(ordered), "utf8");
}

/** First 16 hex digits of the sha256 of the key's SPKI DER, as `workspacePublicKey` gives. */
export function keyIdOf(publicKeyPem: string): string {
	const der = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
	return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

/** The comment a proof is published as: a line a person reads, then the proof as JSON. */
export function proofComment(proof: AcceptanceProof): string {
	const what =
		proof.kind === "accept"
			? `${proof.item} aprovado no Letra`
			: `dispensado do aceite do Letra (${proof.reason})`;
	return [
		PROOF_MARKER,
		`**Aceite do Letra:** ${what} para o commit \`${proof.headSha.slice(0, 7)}\`, por \`${proof.actor}\`.`,
		"",
		"```json",
		JSON.stringify(proof, null, 2),
		"```",
	].join("\n");
}

/** The proofs in comment bodies: only comments with the marker, only well-formed proofs. */
export function proofsInComments(bodies: string[]): AcceptanceProof[] {
	const proofs: AcceptanceProof[] = [];
	for (const body of bodies) {
		if (!body.includes(PROOF_MARKER)) continue;
		const block = body.match(/```json\s*\n([\s\S]*?)\n```/);
		if (!block) continue;
		try {
			const value = JSON.parse(block[1] as string) as unknown;
			if (isProof(value)) proofs.push(value);
		} catch {
			// Not a proof: ignored, the check names what is missing.
		}
	}
	return proofs;
}

function isProof(value: unknown): value is AcceptanceProof {
	if (typeof value !== "object" || value === null) return false;
	const p = value as Record<string, unknown>;
	return (
		p.v === 1 &&
		(p.kind === "accept" || p.kind === "waive") &&
		typeof p.repo === "string" &&
		typeof p.pr === "number" &&
		typeof p.headSha === "string" &&
		(p.item === null || (typeof p.item === "string" && ITEM_ID.test(p.item))) &&
		(p.reason === null || typeof p.reason === "string") &&
		typeof p.actor === "string" &&
		typeof p.issuedAt === "string" &&
		typeof p.keyId === "string" &&
		typeof p.signature === "string"
	);
}

/**
 * The Letra item of a pull request: a `Letra: ITEM-<n>` line in the body, otherwise
 * `item-<n>` in the branch name. Null when neither names one.
 */
export function itemOfPullRequest(body: string | null, branch: string): string | null {
	const line = (body ?? "").match(/^\s*Letra:\s*(ITEM-\d+)\s*$/im);
	if (line) return line[1] as string;
	const fromBranch = branch.match(/(?:^|[/_-])item-(\d+)(?:[/_-]|$)/i);
	return fromBranch ? `ITEM-${fromBranch[1]}` : null;
}

export interface PullRequestState {
	repo: string;
	pr: number;
	headSha: string;
	item: string | null;
}

export interface Verdict {
	ok: boolean;
	/** One line: what passed, or why it did not. */
	summary: string;
	/** Why each proof found was not enough, for the check's details. */
	rejected: string[];
}

/**
 * ITEM-164 AC4: green only with a proof whose signature is valid for one of the known
 * keys, for this repository, pull request and current commit, accepting this pull
 * request's item, or waiving it with a reason.
 */
export function verifyAcceptance(
	state: PullRequestState,
	proofs: AcceptanceProof[],
	keys: Map<string, string>,
): Verdict {
	const rejected: string[] = [];
	for (const proof of proofs) {
		const problem = proofProblem(state, proof, keys);
		if (!problem) {
			const what =
				proof.kind === "accept" ? `${proof.item} aceito` : `dispensa (${proof.reason})`;
			return {
				ok: true,
				summary: `${what} por ${proof.actor} para ${state.headSha.slice(0, 7)}.`,
				rejected,
			};
		}
		rejected.push(`prova de ${proof.issuedAt}: ${problem}`);
	}
	if (!SHA.test(state.headSha)) return { ok: false, summary: "commit do PR inválido.", rejected };
	const next = state.item
		? `Aprove ${state.item} no Letra e rode \`letra pr accept ${state.pr}\`.`
		: `O PR não indica item do Letra: ponha \`Letra: ITEM-<n>\` no corpo, ou rode \`letra pr waive ${state.pr} --reason "<motivo>"\`.`;
	const summary =
		proofs.length === 0
			? `Nenhuma prova de aceite do Letra no PR. ${next}`
			: `Nenhuma prova válida para o commit ${state.headSha.slice(0, 7)}.`;
	return { ok: false, summary, rejected };
}

function proofProblem(
	state: PullRequestState,
	proof: AcceptanceProof,
	keys: Map<string, string>,
): string | null {
	const key = keys.get(proof.keyId);
	if (!key) return `chave ${proof.keyId} não está em .github/letra-aceite/chaves/ do main.`;
	const { signature, ...claim } = proof;
	let valid = false;
	try {
		valid = verify(null, canonicalClaim(claim), key, Buffer.from(signature, "base64url"));
	} catch {
		valid = false;
	}
	if (!valid) return "assinatura inválida.";
	if (proof.repo !== state.repo) return `é do repositório ${proof.repo}.`;
	if (proof.pr !== state.pr) return `é do PR #${proof.pr}.`;
	if (proof.headSha !== state.headSha)
		return `é do commit ${proof.headSha.slice(0, 7)}, e o PR está em ${state.headSha.slice(0, 7)}: aprove de novo depois do push.`;
	if (proof.kind === "waive") return proof.reason?.trim() ? null : "dispensa sem motivo.";
	if (!state.item) return `aceita ${proof.item}, mas o PR não indica item do Letra.`;
	if (proof.item !== state.item) return `aceita ${proof.item}, e o PR é de ${state.item}.`;
	return null;
}
