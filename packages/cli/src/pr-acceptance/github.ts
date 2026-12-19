/**
 * ITEM-164: the pull request, read and commented on through the human's `gh`. No
 * token of its own: what `gh` is logged in as is who publishes the proof.
 */
import { execFileSync } from "node:child_process";

export interface PullRequestInfo {
	repo: string;
	number: number;
	headSha: string;
	branch: string;
	body: string;
	url: string;
}

export interface GitHubClient {
	view(pr: number, repo?: string): PullRequestInfo;
	comment(pr: number, body: string, repo?: string): void;
}

function gh(args: string[], input?: string): string {
	try {
		return execFileSync("gh", args, {
			encoding: "utf8",
			input,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
	} catch (error) {
		const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
		const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
		throw new Error(
			missing
				? "GH_UNAVAILABLE: o GitHub CLI (gh) não foi encontrado. Instale e faça login com `gh auth login`."
				: `GH_FAILED: gh ${args.slice(0, 2).join(" ")} falhou${stderr ? `: ${stderr}` : "."}`,
		);
	}
}

export const githubCli: GitHubClient = {
	view(pr, repo) {
		const raw = gh([
			"pr",
			"view",
			String(pr),
			"--json",
			"number,headRefOid,headRefName,body,url",
			...(repo ? ["--repo", repo] : []),
		]);
		const value = JSON.parse(raw) as {
			number: number;
			headRefOid: string;
			headRefName: string;
			body: string;
			url: string;
		};
		const slug = value.url.match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
		if (!slug) throw new Error(`GH_FAILED: endereço do PR inesperado: ${value.url}`);
		return {
			repo: slug,
			number: value.number,
			headSha: value.headRefOid,
			branch: value.headRefName,
			body: value.body ?? "",
			url: value.url,
		};
	},
	comment(pr, body, repo) {
		gh(
			["pr", "comment", String(pr), "--body-file", "-", ...(repo ? ["--repo", repo] : [])],
			body,
		);
	},
};
