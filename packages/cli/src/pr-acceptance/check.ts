/**
 * ITEM-164 AC4: the GitHub check `letra-aceite`.
 *
 * Runs in the Action with the code and the keys of the base branch (the event is
 * `pull_request_target`, and the PR's code is never checked out), so a PR cannot
 * change the verifier or add a key to approve itself. It reads the PR and its
 * comments through the API, verifies the proofs and sets the commit status
 * `letra-aceite` on the PR's head commit with the Action's token: a status set by
 * any other credential does not satisfy a rule that expects GitHub Actions.
 *
 * Runs directly with Node's type stripping: no build, only `node:` imports.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AcceptanceProof,
	type Verdict,
	itemOfPullRequest,
	keyIdOf,
	proofsInComments,
	verifyAcceptance,
} from "./proof.ts";

export const STATUS_CONTEXT = "letra-aceite";

export interface CheckInput {
	repo: string;
	pr: number;
	token: string;
	keysDir: string;
	api?: string;
	fetch?: typeof fetch;
}

/** The keys in `.github/letra-aceite/chaves/`, by key id. A file whose name is not its key id is ignored. */
export function loadKeys(dir: string): { keys: Map<string, string>; ignored: string[] } {
	const keys = new Map<string, string>();
	const ignored: string[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".pub"));
	} catch {
		return { keys, ignored };
	}
	for (const name of names) {
		try {
			const pem = readFileSync(join(dir, name), "utf8");
			const id = keyIdOf(pem);
			if (`${id}.pub` === name) keys.set(id, pem);
			else ignored.push(`${name}: a chave tem id ${id}`);
		} catch {
			ignored.push(`${name}: não é uma chave pública`);
		}
	}
	return { keys, ignored };
}

async function api<T>(input: CheckInput, path: string, init?: RequestInit): Promise<T> {
	const doFetch = input.fetch ?? fetch;
	const response = await doFetch(`${input.api ?? "https://api.github.com"}${path}`, {
		...init,
		headers: {
			accept: "application/vnd.github+json",
			authorization: `Bearer ${input.token}`,
			"x-github-api-version": "2022-11-28",
			...(init?.body ? { "content-type": "application/json" } : {}),
		},
	});
	if (!response.ok)
		throw new Error(`GitHub ${init?.method ?? "GET"} ${path}: ${response.status}`);
	return (await response.json()) as T;
}

async function commentBodies(input: CheckInput): Promise<string[]> {
	const bodies: string[] = [];
	for (let page = 1; page <= 50; page++) {
		const batch = await api<{ body: string | null }[]>(
			input,
			`/repos/${input.repo}/issues/${input.pr}/comments?per_page=100&page=${page}`,
		);
		bodies.push(...batch.map((comment) => comment.body ?? ""));
		if (batch.length < 100) break;
	}
	return bodies;
}

export interface CheckResult extends Verdict {
	headSha: string;
	proofs: AcceptanceProof[];
	ignoredKeys: string[];
}

export async function runCheck(input: CheckInput): Promise<CheckResult> {
	const pr = await api<{ head: { sha: string; ref: string }; body: string | null }>(
		input,
		`/repos/${input.repo}/pulls/${input.pr}`,
	);
	const { keys, ignored } = loadKeys(input.keysDir);
	const proofs = proofsInComments(await commentBodies(input));
	const verdict = verifyAcceptance(
		{
			repo: input.repo,
			pr: input.pr,
			headSha: pr.head.sha,
			item: itemOfPullRequest(pr.body, pr.head.ref),
		},
		proofs,
		keys,
	);
	await api(input, `/repos/${input.repo}/statuses/${pr.head.sha}`, {
		method: "POST",
		body: JSON.stringify({
			state: verdict.ok ? "success" : "failure",
			context: STATUS_CONTEXT,
			// GitHub cuts the description at 140 characters.
			description: verdict.summary.slice(0, 140),
		}),
	});
	return { ...verdict, headSha: pr.head.sha, proofs, ignoredKeys: ignored };
}

async function main(): Promise<void> {
	const repo = process.env.GITHUB_REPOSITORY ?? "";
	const pr = Number(process.env.LETRA_PR ?? "");
	const token = process.env.GITHUB_TOKEN ?? "";
	if (!repo || !Number.isInteger(pr) || pr <= 0 || !token) {
		console.error("letra-aceite: GITHUB_REPOSITORY, LETRA_PR e GITHUB_TOKEN são obrigatórios.");
		process.exit(2);
	}
	const result = await runCheck({
		repo,
		pr,
		token,
		keysDir: process.env.LETRA_KEYS_DIR ?? ".github/letra-aceite/chaves",
	});
	console.log(`${result.ok ? "verde" : "vermelho"}: ${result.summary}`);
	for (const line of result.rejected) console.log(`  - ${line}`);
	for (const line of result.ignoredKeys) console.log(`  chave ignorada: ${line}`);
	// The status is the result; the job fails too, so the run shows it.
	if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		console.error(`letra-aceite: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(2);
	});
}
