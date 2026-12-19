/**
 * ITEM-164: `letra pr accept|waive|key`. The human publishes, on a pull request, a
 * proof signed with the workspace key that the Letra item of the PR was approved (or
 * that the PR is waived, with a reason). The GitHub check `letra-aceite` verifies it.
 */
import { createInterface } from "node:readline";
import { Command } from "commander";
import { loadWorkflow } from "./flow-init.js";
import { itemsInFinalStage } from "../execution-runs/final-stage.js";
import { resolveActiveFlowFor } from "../flow-definition/resolve.js";
import { detectAgentRuntime, resolveCliActor } from "../identity/agent-runtime.js";
import { requireLocalHumanStrict } from "../identity/guard.js";
import { signWithWorkspaceKey, workspacePublicKey } from "../identity/signing.js";
import { type GitHubClient, githubCli } from "../pr-acceptance/github.js";
import {
	type AcceptanceClaim,
	type AcceptanceProof,
	canonicalClaim,
	itemOfPullRequest,
	proofComment,
} from "../pr-acceptance/proof.js";
import { logEntry, queryLog } from "../session-log.js";

export interface PrCommandDeps {
	github: GitHubClient;
	/** Asks the human to type a word; resolves with what was typed, or null with no terminal. */
	confirm: (question: string) => Promise<string | null>;
	now: () => Date;
	cwd: () => string;
}

async function terminalConfirm(question: string): Promise<string | null> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return await new Promise<string>((resolve) => rl.question(question, resolve));
	} finally {
		rl.close();
	}
}

const defaultDeps: PrCommandDeps = {
	github: githubCli,
	confirm: terminalConfirm,
	now: () => new Date(),
	cwd: () => process.cwd(),
};

class Refusal extends Error {
	constructor(
		readonly reasonCode: string,
		message: string,
		readonly humanRequired = false,
	) {
		super(message);
	}
}

function refuse(error: unknown): void {
	const refusal =
		error instanceof Refusal
			? error
			: new Refusal(
					"PR_ACCEPTANCE_FAILED",
					error instanceof Error ? error.message : String(error),
				);
	console.log(
		JSON.stringify(
			{
				outcome: "rejected",
				reasonCode: refusal.reasonCode,
				reason: refusal.message,
				humanRequired: refusal.humanRequired,
			},
			null,
			2,
		),
	);
	process.exitCode = 1;
}

/** Only the local human, at their own terminal, signs (AC2): checked before anything else. */
function localHuman(root: string, operation: string): string {
	if (detectAgentRuntime())
		throw new Refusal(
			"HUMAN_REQUIRED",
			"A prova de aceite é assinada só pelo humano. Rode o comando no seu terminal, fora do agente.",
			true,
		);
	const actor = resolveCliActor(root);
	const refusal = requireLocalHumanStrict(root, actor, operation);
	if (refusal) throw new Refusal("HUMAN_ACTOR_REQUIRED", refusal, true);
	return actor;
}

/**
 * AC1: the item reached a final stage (zone `done` of the definition it is pinned to)
 * through an approved gate decision recorded in the log. Never decided by stage or
 * gate names.
 */
function assertApproved(root: string, item: string): void {
	const workflow = loadWorkflow(root);
	if (!workflow?.items.some((entry) => entry.id === item))
		throw new Refusal("ITEM_NOT_FOUND", `${item} não existe neste workspace.`);
	if (!itemsInFinalStage(root, workflow).has(item))
		throw new Refusal(
			"ACCEPTANCE_GATE_MISSING",
			`${item} ainda não foi aprovado no Letra: a aprovação humana do gate final não está registrada. Aprove no board e rode o comando de novo.`,
			true,
		);
	const flow = resolveActiveFlowFor(root, workflow, { itemId: item }).flow;
	const approvedIntoFinal = queryLog(root, {
		itemId: item,
		action: "decision",
		all: true,
		debug: true,
	}).some(
		(entry) =>
			entry.details.decision === "approve" &&
			flow?.stages.find((stage) => stage.id === entry.details.to)?.zone === "done",
	);
	if (!approvedIntoFinal)
		throw new Refusal(
			"ACCEPTANCE_GATE_MISSING",
			`${item} está concluído, mas o log não tem a decisão humana que o aprovou. Nada foi publicado.`,
			true,
		);
}

function publish(
	root: string,
	deps: PrCommandDeps,
	claim: Omit<AcceptanceClaim, "v" | "actor" | "issuedAt" | "keyId">,
	actor: string,
	repo?: string,
): AcceptanceProof {
	const { keyId } = workspacePublicKey(root);
	const full: AcceptanceClaim = {
		v: 1,
		...claim,
		actor,
		issuedAt: deps.now().toISOString(),
		keyId,
	};
	const proof: AcceptanceProof = {
		...full,
		signature: signWithWorkspaceKey(root, actor, canonicalClaim(full)),
	};
	deps.github.comment(claim.pr, proofComment(proof), repo);
	logEntry(
		root,
		"pr_acceptance_issued",
		proof.kind === "accept"
			? `Aceite do Letra publicado no PR #${proof.pr} (${proof.item})`
			: `Dispensa do aceite publicada no PR #${proof.pr}: ${proof.reason}`,
		{
			itemId: proof.item ?? undefined,
			details: {
				kind: proof.kind,
				repo: proof.repo,
				pr: proof.pr,
				headSha: proof.headSha,
				actor,
				keyId,
				...(proof.reason ? { reason: proof.reason } : {}),
			},
		},
	);
	return proof;
}

function prNumber(value: string): number {
	if (!/^\d+$/.test(value) || Number(value) <= 0)
		throw new Refusal("PR_INVALID", `Número de PR inválido: ${value}.`);
	return Number(value);
}

export default function prCommand(deps: PrCommandDeps = defaultDeps): Command {
	const command = new Command("pr").description(
		"Aceite do Letra no GitHub: prova assinada de que o item do PR foi aprovado",
	);

	command
		.command("accept")
		.description("Publica no PR a prova assinada da aprovação do item no Letra")
		.argument("<number>", "Número do PR")
		.option("--item <id>", "Item do Letra (padrão: o que o PR indica)")
		.option("--repo <owner/name>", "Repositório (padrão: o da pasta atual)")
		.action(async (value: string, options: { item?: string; repo?: string }) => {
			try {
				const root = deps.cwd();
				const actor = localHuman(root, "pr.accept");
				const pr = deps.github.view(prNumber(value), options.repo);
				// The check compares with the item the PR names, so that is the item signed.
				const item = itemOfPullRequest(pr.body, pr.branch);
				if (!item)
					throw new Refusal(
						"PR_ITEM_MISSING",
						`O PR #${pr.number} não indica item do Letra. Ponha \`Letra: ${options.item ?? "ITEM-<n>"}\` no corpo do PR, ou use \`letra pr waive\` para um PR sem item.`,
					);
				if (options.item && options.item !== item)
					throw new Refusal(
						"PR_ITEM_MISMATCH",
						`O PR #${pr.number} é de ${item}, não de ${options.item}. A verificação compara com o item do PR.`,
					);
				assertApproved(root, item);
				const proof = publish(
					root,
					deps,
					{
						kind: "accept",
						repo: pr.repo,
						pr: pr.number,
						headSha: pr.headSha,
						item,
						reason: null,
					},
					actor,
					options.repo,
				);
				console.log(
					JSON.stringify(
						{
							outcome: "accepted",
							reasonCode: "PR_ACCEPTANCE_PUBLISHED",
							...proof,
							url: pr.url,
						},
						null,
						2,
					),
				);
			} catch (error) {
				refuse(error);
			}
		});

	command
		.command("waive")
		.description("Publica no PR uma dispensa assinada, com motivo, para um PR sem item")
		.argument("<number>", "Número do PR")
		.requiredOption("--reason <text>", "Por que o PR entra sem item do Letra")
		.option("--repo <owner/name>", "Repositório (padrão: o da pasta atual)")
		.action(async (value: string, options: { reason: string; repo?: string }) => {
			try {
				const root = deps.cwd();
				const actor = localHuman(root, "pr.waive");
				const reason = options.reason.trim();
				if (!reason)
					throw new Refusal("WAIVER_REASON_REQUIRED", "A dispensa precisa de um motivo.");
				const pr = deps.github.view(prNumber(value), options.repo);
				const typed = await deps.confirm(
					`Dispensar o PR #${pr.number} (${pr.url}) do aceite do Letra, no commit ${pr.headSha.slice(0, 7)}, pelo motivo "${reason}"? Digite DISPENSAR para confirmar: `,
				);
				if (typed === null)
					throw new Refusal(
						"NO_INTERACTIVE_TERMINAL",
						"A dispensa exige confirmação num terminal interativo. Rode o comando no seu terminal.",
						true,
					);
				if (typed.trim() !== "DISPENSAR")
					throw new Refusal(
						"NOT_CONFIRMED",
						"Dispensa não confirmada. Nada foi publicado.",
						true,
					);
				const proof = publish(
					root,
					deps,
					{
						kind: "waive",
						repo: pr.repo,
						pr: pr.number,
						headSha: pr.headSha,
						item: null,
						reason,
					},
					actor,
					options.repo,
				);
				console.log(
					JSON.stringify(
						{
							outcome: "accepted",
							reasonCode: "PR_WAIVER_PUBLISHED",
							...proof,
							url: pr.url,
						},
						null,
						2,
					),
				);
			} catch (error) {
				refuse(error);
			}
		});

	command
		.command("key")
		.description("Mostra a chave pública do workspace, para versionar no repositório")
		.action(() => {
			try {
				const { keyId, publicKeyPem } = workspacePublicKey(deps.cwd());
				console.log(
					JSON.stringify(
						{
							keyId,
							path: `.github/letra-aceite/chaves/${keyId}.pub`,
							publicKeyPem,
							next: `Grave publicKeyPem em .github/letra-aceite/chaves/${keyId}.pub no repositório, por um PR integrado antes de ligar a proteção do main.`,
						},
						null,
						2,
					),
				);
			} catch (error) {
				refuse(error);
			}
		});

	return command;
}
