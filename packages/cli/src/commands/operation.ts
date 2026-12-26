import { resolve } from "node:path";
import { Command, Option } from "commander";
import { surfacePayload } from "../domain-operations/compact-result.js";
import { withoutPersonalPath } from "../gate-checks/redact.js";
import { withWorkspace, withWorkspaceOf, workspaceContext } from "../workspace/entry.js";
import { resolveCliActor, resolveCliOnBehalfOf } from "../identity/agent-runtime.js";
import { resolveSessionExecutor } from "../identity/session-executor.js";
import { presenceProofFor } from "../identity/policy-presence.js";
import { itemActionPresenceDetails, PRESENCE_OPERATIONS, transitionPresenceDetails } from "../workflow-policy/policy.js";
import { activityOperation, migrateRunWorkflowOperation } from "../domain-operations/service.js";
import { signWithHumanPresence } from "../identity/presence.js";
import { validateExecutionUsage, type ExecutionUsage } from "../usage/execution-usage.js";

/** Parses `--usage-json` of `operation event` (ITEM-93): counts only, same shape as the MCP `usage` field. */
export function parseUsageJson(text: string): ExecutionUsage {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("--usage-json must be valid JSON, e.g. '{\"inputTokens\":1200,\"outputTokens\":340}'.");
	}
	const checked = validateExecutionUsage(value);
	if ("error" in checked) throw new Error(`--usage-json: ${checked.error}`);
	return checked.usage;
}

function collectEvidence(value: string, previous: string[]): string[] {
	return [...previous, value];
}

/**
 * Prints the operation result and mirrors its outcome in the exit code
 * (ITEM-25): a refused operation exits 1 so scripts and agents do not read it
 * as success. "approval-required" is an accepted request waiting for a human,
 * not a refusal, and keeps 0; read-only payloads (activity) have no outcome.
 */
export function printJson(value: unknown, options: { hidePersonalPath?: boolean } = {}): void {
	// ITEM-92: an operation result prints its compact form; the direction stays in `letra direction`.
	const payload = surfacePayload(value, resolveSessionExecutor()?.id);
	const answer = options.hidePersonalPath ? withWorkspace(payload, withoutPersonalPath(workspaceContext())) : withWorkspaceOf(payload);
	process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
	if (isRejected(value)) process.exitCode = 1;
}

/**
 * ITEM-96: the executor of an operation is the one the caller names, else the one of the
 * agent session running the command. A person at a terminal has none and must say which.
 */
export function requireExecutor(explicit?: string): string {
	const id = explicit?.trim() || resolveSessionExecutor()?.id;
	if (!id) throw new Error("EXECUTOR_REQUIRED: informe --executor <executor-id>; fora de um agente o Letra não deriva um executor.");
	return id;
}

function isRejected(value: unknown): boolean {
	return typeof value === "object" && value !== null && (value as { outcome?: unknown }).outcome === "rejected";
}

export default function operationCommand(): Command {
	const command = new Command("operation").description(
		"Execute controlled harness operations with structured JSON results",
	);

	command.command("run-migrate-workflow <run-id>")
		.requiredOption("--to-version <version-id>", "Published workflow version ID")
		.requiredOption("--to-stage <stage-id>", "Destination stage ID")
		.requiredOption("--run-revision <revision>", "Expected Run revision", (value) => Number(value))
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Audited migration reason")
		.action(async (runId: string, options: { toVersion: string; toStage: string; runRevision: number; expectedRevision: string; reason: string }) => {
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root);
			const details = { runId, toWorkflowVersionId: options.toVersion, toStageId: options.toStage, expectedRunRevision: options.runRevision, expectedDirectionRevision: options.expectedRevision, reason: options.reason };
			// Only a human present at the terminal can sign; otherwise the operation
			// reaches the domain unsigned and is refused there, audited, with
			// humanRequired (ITEM-51, ITEM-10).
			const proof = actor.startsWith("human:")
				? (await signWithHumanPresence(root, actor, "run.workflow.migrate", details, { summary: `Migrar a Run ${runId} para o estágio ${options.toStage}.`, expected: runId })).proof
				: undefined;
			printJson(migrateRunWorkflowOperation(root, { ...details, expectedRevision: options.expectedRevision, actor, proof }));
		});

	command.command("reclaim-expired-claims")
		.option("--item <item-id>", "Recover only this explicitly selected item")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Audited recovery reason")
		.option("--actor <actor>", "System recovery actor", "system:cli-recovery")
		.option("--idempotency-key <key>", "Idempotency key")
		.action(async (options: { item?: string; expectedRevision: string; reason: string; actor: string; idempotencyKey?: string }) => {
			const { reclaimExpiredClaimsOperation } = await import("../domain-operations/service.js");
			printJson(await reclaimExpiredClaimsOperation(resolve(process.cwd()), {
				itemId: options.item,
				expectedRevision: options.expectedRevision,
				reason: options.reason,
				actor: options.actor,
				idempotencyKey: options.idempotencyKey,
			}));
		});

	command.command("close-orphan-runs")
		.description("Close the active Runs of items already in a final stage (idempotent; never deletes)")
		.option("--dry-run", "List the Runs that would be closed without changing anything")
		.option("--reason <reason>", "Audited reason", "Close the Runs left by items already in a final stage.")
		.option("--actor <actor>", "Actor recorded in the audit (default: the current runtime identity)")
		.action(async (options: { dryRun?: boolean; reason: string; actor?: string }) => {
			const root = resolve(process.cwd());
			const { closeOrphanRunsOperation } = await import("../domain-operations/service.js");
			printJson(closeOrphanRunsOperation(root, { dryRun: options.dryRun === true, reason: options.reason, actor: resolveCliActor(root, options.actor) }));
		});

	command
		.command("event <item-id>")
		.requiredOption("--status <status>", "started, heartbeat, succeeded ou failed")
		.option("--executor <executor-id>", "Executor externo (padrão: o executor da sessão do agente)")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for the operation")
		.option("--actor <actor>", "Identidade do actor", "agent:codex")
		.option("--message <message>", "Mensagem do evento")
		.option("--recovery <recovery>", "retry, release, handoff ou human")
		.option("--error-code <code>", "Código da falha")
		.option("--usage-json <json>", "Real token usage of the adapter, counts only: {\"inputTokens\":N,\"outputTokens\":N,\"cacheReadTokens\":N,\"cacheCreationTokens\":N,\"model\":\"...\"}")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(async (itemId: string, options: { status: "started" | "heartbeat" | "succeeded" | "failed"; executor: string; expectedRevision: string; reason: string; actor: string; message?: string; recovery?: "retry" | "release" | "handoff" | "human"; errorCode?: string; usageJson?: string; idempotencyKey?: string }) => {
			const { recordExecutionEvent } = await import("../domain-operations/service.js");
			const usage = options.usageJson === undefined ? undefined : parseUsageJson(options.usageJson);
			printJson(await recordExecutionEvent(resolve(process.cwd()), { itemId, status: options.status, executorId: requireExecutor(options.executor), expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, message: options.message, recovery: options.recovery, errorCode: options.errorCode, ...(usage ? { usage } : {}), idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("claim <item-id>")
		.option("--executor <executor-id>", "Executor externo (padrão: o executor da sessão do agente)")
		.requiredOption("--capability <capability>", "Capability usada")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for the operation")
		.option("--actor <actor>", "Identidade do actor", "agent:codex")
		.option("--ttl <minutes>", "TTL do claim em minutos", (value) => Number(value), 30)
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(async (itemId: string, options: { executor: string; capability: string; expectedRevision: string; reason: string; actor: string; ttl: number; idempotencyKey?: string }) => {
			const { claimOperation } = await import("../domain-operations/service.js");
			printJson(await claimOperation(resolve(process.cwd()), { itemId, executorId: requireExecutor(options.executor), capability: options.capability, expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, ttlMinutes: options.ttl, idempotencyKey: options.idempotencyKey }));
		});
	command
		.command("link-item-spec <item-id>")
		.requiredOption("--spec <spec-id>", "Existing spec ID under workspace data directory")
		.requiredOption("--run <run-id>", "Selected Run ID")
		.option("--executor <executor-id>", "Executor that owns the selected Run (padrão: o executor da sessão do agente)")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for linking the spec")
		.option("--actor <actor>", "Stage actor", "agent:codex")
		.option("--idempotency-key <key>", "Idempotency key")
		.action(async (itemId: string, options: { spec: string; run: string; executor: string; expectedRevision: string; reason: string; actor: string; idempotencyKey?: string }) => {
			const { linkItemSpecOperation } = await import("../domain-operations/service.js");
			printJson(await linkItemSpecOperation(resolve(process.cwd()), {
				itemId,
				specId: options.spec,
				runId: options.run,
				executorId: requireExecutor(options.executor),
				expectedRevision: options.expectedRevision,
				reason: options.reason,
				actor: options.actor,
				idempotencyKey: options.idempotencyKey,
			}));
		});

	command
		.command("activate-work <item-id>")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Human prioritization reason")
		.option("--actor <actor>", "Identidade do actor (padrão: a do runtime atual)", undefined)
		.action(async (itemId: string, options: { expectedRevision: string; reason: string; actor: string }) => {
			// ITEM-69: who may activate is the workflow's `activate` policy; the CLI
			// has no human check of its own and asks for presence only if declared.
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root, options.actor);
			const onBehalfOf = resolveCliOnBehalfOf(root, actor);
			const { activateWorkOperation, effectiveItemActionPolicy } = await import("../domain-operations/service.js");
			const proof = await presenceProofFor(root, { actor, onBehalfOf }, effectiveItemActionPolicy(root, { action: "activate", itemId }), PRESENCE_OPERATIONS.activate, itemActionPresenceDetails({ itemId, expectedRevision: options.expectedRevision }), { summary: `Ativar o ${itemId}: ${options.reason}`, expected: itemId });
			printJson(await activateWorkOperation(root, { itemId, expectedRevision: options.expectedRevision, reason: options.reason, actor, onBehalfOf, proof }));
		});

	command
		.command("update-item <item-id>")
		.requiredOption("--description <description>", "Nova descrição do item")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for the change")
		.option("--actor <actor>", "Identidade do actor (padrão: a do runtime atual)", undefined)
		.option("--idempotency-key <key>", "Idempotency key")
		.action(async (itemId: string, options: { description: string; expectedRevision: string; reason: string; actor?: string; idempotencyKey?: string }) => {
			// Who may edit is the stage's policy, as for creation; the actor is the
			// caller's real identity, so an agent is audited as the agent (ITEM-51).
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root, options.actor);
			const onBehalfOf = resolveCliOnBehalfOf(root, actor);
			const { updateItemOperation, effectiveItemActionPolicy } = await import("../domain-operations/service.js");
			const proof = await presenceProofFor(root, { actor, onBehalfOf }, effectiveItemActionPolicy(root, { action: "update", itemId }), PRESENCE_OPERATIONS.update, itemActionPresenceDetails({ itemId, expectedRevision: options.expectedRevision }), { summary: `Alterar o ${itemId}: ${options.reason}`, expected: itemId });
			printJson(await updateItemOperation(root, { itemId, description: options.description, expectedRevision: options.expectedRevision, reason: options.reason, actor, onBehalfOf, proof, idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("delete-item <item-id>")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for removing the item")
		.option("--actor <actor>", "Identidade do actor (padrão: a do runtime atual)", undefined)
		.option("--idempotency-key <key>", "Idempotency key")
		.action(async (itemId: string, options: { expectedRevision: string; reason: string; actor?: string; idempotencyKey?: string }) => {
			// ITEM-69 AC6: removal follows the workflow's `delete` policy for the
			// item's stage; the actor is the caller's real identity (ITEM-51).
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root, options.actor);
			const onBehalfOf = resolveCliOnBehalfOf(root, actor);
			const { deleteItemOperation, effectiveItemActionPolicy } = await import("../domain-operations/service.js");
			const proof = await presenceProofFor(root, { actor, onBehalfOf }, effectiveItemActionPolicy(root, { action: "delete", itemId }), PRESENCE_OPERATIONS.delete, itemActionPresenceDetails({ itemId, expectedRevision: options.expectedRevision }), { summary: `Remover o ${itemId}: ${options.reason}`, expected: itemId });
			printJson(await deleteItemOperation(root, { itemId, expectedRevision: options.expectedRevision, reason: options.reason, actor, onBehalfOf, proof, idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("validate")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for the operation")
		.option("--item <item-id>", "Item alvo quando não há Run selecionada")
		.option("--run <run-id>", "Seleciona o Run cuja direção foi consultada")
		.option("--executor <executor-id>", "Executor que detém o claim")
		.option("--actor <actor>", "Identidade do actor (padrão: a do runtime atual)")
		.action(async (options: { expectedRevision: string; reason: string; item?: string; run?: string; executor?: string; actor?: string }) => {
			const { runValidationOperation } = await import("../domain-operations/service.js");
			const root = resolve(process.cwd());
			const { expectedRevision, reason } = options;
			printJson(await runValidationOperation(root, { expectedRevision, reason, itemId: options.item, runId: options.run, executorId: options.executor, actor: resolveCliActor(root, options.actor) }));
		});
	command
		.command("run-gate-checks <item-id>")
		.description("Run the commands the workflow declares for the exit gate of the item's stage, in the current folder's checkout")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for the operation")
		.option("--executor <executor-id>", "Executor que detém o claim (padrão: o executor da sessão do agente)")
		.option("--actor <actor>", "Identidade do actor (padrão: a do runtime atual)")
		.action(async (itemId: string, options: { expectedRevision: string; reason: string; executor?: string; actor?: string }) => {
			const { runGateChecksOperation } = await import("../domain-operations/service.js");
			const root = resolve(process.cwd());
			const input = { itemId, codeRoot: root, executorId: requireExecutor(options.executor), expectedRevision: options.expectedRevision, reason: options.reason, actor: resolveCliActor(root, options.actor) };
			printJson(await runGateChecksOperation(root, input, (line) => process.stderr.write(`${line}\n`)), { hidePersonalPath: true });
		});
	command.command("activity [item-id]").action((itemId?: string) => printJson(activityOperation(resolve(process.cwd()), itemId)));
	command
		.command("gate-decision <item-id>")
		.addOption(new Option("--decision <decision>", "approve, request-changes ou reject").choices(["approve", "request-changes", "reject"]).makeOptionMandatory())
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Audited human decision reason")
		.action(async (itemId: string, options: { decision: "approve" | "request-changes" | "reject"; expectedRevision: string; reason: string }) => {
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root);
			const onBehalfOf = resolveCliOnBehalfOf(root, actor);
			const details = { itemId, decision: options.decision, expectedRevision: options.expectedRevision, reason: options.reason };
			// ITEM-69: the presence of a gate decision is the one the workflow
			// declares; a human gate without a declaration still asks (ITEM-10).
			const { decideGateOperation, effectiveGateDecisionPolicy } = await import("../domain-operations/service.js");
			const proof = await presenceProofFor(root, { actor, onBehalfOf }, effectiveGateDecisionPolicy(root, { itemId, decision: options.decision }), "gate.decision", details, { summary: `Decisão "${options.decision}" no gate do ${itemId}: ${options.reason}`, expected: itemId });
			printJson(await decideGateOperation(root, { ...details, actor, onBehalfOf, proof }));
		});

	command.command("evidence <item-id>")
		.option("--executor <executor-id>", "Executor externo (padrão: o executor da sessão do agente)")
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Reason")
		.requiredOption("--kind <kind>", "diff, file, command, test ou artifact")
		.requiredOption("--value <value>", "Valor/path")
		.requiredOption("--source <source>", "Origem observada")
		.option("--actor <actor>", "Actor", "agent:codex")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(async (itemId: string, options: { executor: string; expectedRevision: string; reason: string; kind: "diff" | "file" | "command" | "test" | "artifact"; value: string; source: string; actor: string; idempotencyKey?: string }) => {
			const { submitEvidenceOperation } = await import("../domain-operations/service.js");
			printJson(await submitEvidenceOperation(resolve(process.cwd()), { itemId, executorId: requireExecutor(options.executor), expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, evidence: [{ kind: options.kind, value: options.value, source: options.source }], idempotencyKey: options.idempotencyKey }));
		});
	command.command("handoff <item-id>")
		.requiredOption("--to <actor>", "Destino")
		.option("--executor <executor-id>", "Executor (padrão: o executor da sessão do agente)")
		.requiredOption("--summary <summary>", "Resumo")
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Reason")
		.addOption(
			new Option("--evidence <evidence>", "Evidência verificável do handoff")
				.argParser(collectEvidence)
				.default([]),
		)
		.option("--actor <actor>", "Actor", "agent:codex")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(async (itemId: string, options: { to: string; executor: string; summary: string; expectedRevision: string; reason: string; evidence: string[]; actor: string; idempotencyKey?: string }) => {
			const { requestHandoffOperation } = await import("../domain-operations/service.js");
			printJson(await requestHandoffOperation(resolve(process.cwd()), { itemId, to: options.to, executorId: requireExecutor(options.executor), summary: options.summary, evidence: options.evidence, expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("complete-ac <ac-id>")
		.requiredOption("--item <item-id>", "Explicit target item ID")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for completing the criterion")
		.option("--executor <executor-id>", "Executor que produziu a evidência")
		.option("--run <run-id>", "Run cuja direção foi consultada")
		.option("--actor <actor>", "Identidade do actor", "agent:codex")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.addOption(
			new Option("--evidence <evidence>", "Regression evidence")
				.argParser(collectEvidence)
				.default([]),
		)
		.action(
			async (
				acId: string,
				options: {
					item: string;
					expectedRevision: string;
					reason: string;
					evidence: string[];
					executor?: string;
				run?: string;
					actor: string;
					idempotencyKey?: string;
				},
			) => {
				const { completeAcOperation } = await import("../domain-operations/service.js");
				printJson(completeAcOperation(resolve(process.cwd()), { acId, itemId: options.item, executorId: options.executor, runId: options.run, ...options }));
			},
		);

	command
		.command("request-transition <item-id>")
		.requiredOption("--to <stage-id>", "Target stage ID")
		.requiredOption("--expected-revision <revision>", "Direction revision returned by Letra")
		.requiredOption("--reason <reason>", "Reason for requesting the transition")
		.option("--actor <actor>", "Identidade do actor", "agent:codex")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(
			async (
				itemId: string,
				options: {
					to: string;
					expectedRevision: string;
					reason: string;
					actor: string;
					idempotencyKey?: string;
				},
			) => {
				const root = resolve(process.cwd());
				const { requestTransitionOperation, effectiveTransitionPolicy } = await import("../domain-operations/service.js");
				const onBehalfOf = resolveCliOnBehalfOf(root, options.actor);
				const from = (await import("./flow-init.js")).loadWorkflow(root)?.items.find((item) => item.id === itemId)?.stage ?? "";
				const proof = await presenceProofFor(root, { actor: options.actor, onBehalfOf }, effectiveTransitionPolicy(root, { itemId, targetStageId: options.to }), PRESENCE_OPERATIONS.transition, transitionPresenceDetails({ itemId, from, to: options.to, expectedRevision: options.expectedRevision }), { summary: `Mover o ${itemId} para ${options.to}: ${options.reason}`, expected: itemId });
				printJson(
					await requestTransitionOperation(root, {
						itemId,
						targetStageId: options.to,
						expectedRevision: options.expectedRevision,
						reason: options.reason,
						actor: options.actor,
						onBehalfOf,
						proof,
						idempotencyKey: options.idempotencyKey,
					}),
				);
			},
		);

	command.command("passage <item-id>")
		.requiredOption("--stage <stage-id>", "Configured destination stage")
		.requiredOption("--to <actor>", "Configured destination role")
		.option("--executor <executor-id>", "Source executor (padrão: o executor da sessão do agente)")
		.requiredOption("--summary <summary>", "Handoff summary")
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Reason")
		.option("--run <run-id>", "Run cuja direção foi consultada")
		.addOption(new Option("--evidence <evidence>", "Verifiable evidence").argParser(collectEvidence).default([]))
		.option("--actor <actor>", "Source role", "agent:codex")
		.option("--idempotency-key <key>", "Idempotency key")
		.action(async (itemId: string, options: { stage: string; to: string; executor: string; summary: string; expectedRevision: string; reason: string; evidence: string[]; actor: string; run?: string; idempotencyKey?: string }) => {
			const root = resolve(process.cwd());
			const { requestPassageOperation, effectiveTransitionPolicy } = await import("../domain-operations/service.js");
			const onBehalfOf = resolveCliOnBehalfOf(root, options.actor);
			const from = (await import("./flow-init.js")).loadWorkflow(root)?.items.find((item) => item.id === itemId)?.stage ?? "";
			const proof = await presenceProofFor(root, { actor: options.actor, onBehalfOf }, effectiveTransitionPolicy(root, { itemId, targetStageId: options.stage }), PRESENCE_OPERATIONS.transition, transitionPresenceDetails({ itemId, from, to: options.stage, expectedRevision: options.expectedRevision }), { summary: `Passar o ${itemId} para ${options.stage}: ${options.reason}`, expected: itemId });
			printJson(await requestPassageOperation(root, { itemId, targetStageId: options.stage, to: options.to, executorId: requireExecutor(options.executor), runId: options.run, summary: options.summary, evidence: options.evidence, expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, onBehalfOf, proof, idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("release <item-id>")
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Reason for releasing the claim")
		.option("--actor <actor>", "Actor", "agent:codex")
		.option("--idempotency-key <key>", "Chave idempotente da operação")
		.action(async (itemId: string, options: { expectedRevision: string; reason: string; actor: string; idempotencyKey?: string }) => {
			const { releaseClaimOperation } = await import("../domain-operations/service.js");
			printJson(await releaseClaimOperation(resolve(process.cwd()), { itemId, expectedRevision: options.expectedRevision, reason: options.reason, actor: options.actor, idempotencyKey: options.idempotencyKey }));
		});

	command
		.command("request-rework <item-id>")
		.requiredOption("--expected-revision <revision>", "Direction revision")
		.requiredOption("--reason <reason>", "Motivo objetivo do retrabalho")
		.addOption(new Option("--ac <description>", "Critério novo a ser implementado").argParser(collectEvidence).default([]).makeOptionMandatory())
		.option("--actor <actor>", "Identidade do actor, por exemplo reviewer (obrigatória dentro de um agente)")
		.option("--executor <executor-id>", "Executor que detém o claim")
		.action(async (itemId: string, options: { expectedRevision: string; reason: string; ac: string[]; actor?: string; executor?: string }) => {
			const { requestReworkOperation } = await import("../domain-operations/service.js");
			const root = resolve(process.cwd());
			const actor = resolveCliActor(root, options.actor);
			// ITEM-104: no identity is presumed for an agent; it names the role it holds.
			if (actor.startsWith("agent:") && !options.actor) {
				printJson({
					outcome: "rejected",
					reasonCode: "ACTOR_REQUIRED",
					reason: "Dentro de um agente, o retrabalho exige a identidade explícita do papel que detém o claim (--actor) e o executor (--executor).",
					humanRequired: false,
					nextCommand: `letra operation request-rework ${itemId} --actor reviewer --executor ${actor.slice("agent:".length)} --expected-revision ${options.expectedRevision} --reason ${JSON.stringify(options.reason)} --ac ${JSON.stringify(options.ac[0] ?? "<critério>")}`,
				});
				process.exitCode = 1;
				return;
			}
			printJson(await requestReworkOperation(root, {
				itemId,
				expectedRevision: options.expectedRevision,
				reason: options.reason,
				actor,
				executorId: options.executor,
				acceptanceCriteria: options.ac.map((description) => ({ description })),
			}));
		});

	return command;
}
