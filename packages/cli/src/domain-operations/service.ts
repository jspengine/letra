import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { writeGateFor } from "../write-gate/workspace.js";
import { nextOf, type OperationNext } from "./compact-result.js";
import { join, resolve } from "node:path";
import type {
  AgentDirectionSnapshot,
  AgentRegistry,
  AgentRuntimeBinding,
  GateCheckCommandResult,
  GateCheckRecord,
  PullOrder,
  ResolvedFlowStage,
  RunEntity,
  StageActionName,
} from "@letra/types";
import type { Item, Workflow } from "../commands/flow-init.js";
import { normalizeStageZone } from "@letra/types";
import { hasLiveClaim as itemHasLiveClaim, roleFlowStages, selectWork } from "../work-queue/select.js";
import {
  createAgentDirectionSnapshot,
  resolveAgentDirection,
  resolveDirection,
  resolveOperationDirection,
  withRunAssignment,
} from "../agent-direction/service.js";
import {
  createExecutionRun,
  isRunActiveForDirection,
  readExecutionRuns,
  updateExecutionRun,
} from "../execution-runs/store.js";
import { isFinalStage, itemsInFinalStage } from "../execution-runs/final-stage.js";
import {
  listWorkflowDefinitions,
  listWorkflowVersions,
  validateWorkflowContent,
} from "../workflow-versions/service.js";
import { evaluateTransitionRepetition } from "../workflow-versions/repetition-policy.js";
import { PUBLISH_INITIAL_VERSION_COMMAND } from "../workflow-versions/bootstrap.js";
import {
  claimCommand,
  stageWorkCapability,
  claimTarget,
  requiredCapability,
  retryCapability,
  shellArg,
} from "./operation-commands.js";
import { generateAdapters } from "../adapters/generate.js";
import {
  loadWorkflow,
  MAX_STORED_REWORKS,
  runWorkflowDiagnostics,
  saveWorkflow,
  writeWorkflow,
} from "../commands/flow-init.js";
import { entryStage, type StageKind } from "../flow-definition/stage-kinds.js";
import { validate, type ValidationSummary } from "../commands/validate.js";
import { resolveActiveFlow } from "../flow-definition/resolve.js";
import {
  loadHarness,
  resolveHarnessRoot,
  DEFAULT_HARNESS_VERSION,
} from "../harness/loader.js";
import { createWorkspaceBoundary } from "../security/workspace-boundary.js";
import { resolveExecutionWorkspace } from "../orchestrator/execution-workspace.js";
import {
  createLogEntry,
  logEntry,
  type LogAction,
} from "../session-log.js";
import { operationalStore, StorageError } from "../storage/index.js";
import { GateChecker, type GateResult } from "../harness/gate-checker.js";
import { belongsToWorkspace, readCheckout } from "../gate-checks/checkout.js";
import { failedCommandVerdict } from "../gate-checks/record.js";
import { displayPath, outputTail } from "../gate-checks/redact.js";
import { runGateCommand } from "../gate-checks/runner.js";
import {
  getLetraDir,
  resolveDataDir,
  resolveWorkspaceRoot,
} from "../workspace/resolver.js";
import {
  assertOperationLevel,
  OPERATION_REQUIRED_LEVELS,
  requireLocalHumanStrict,
} from "../identity/guard.js";
import {
  assertSignedOperation,
  type SignedOperationProof,
} from "../identity/signing.js";
import {
  effectivePolicy,
  gateDecisionPolicy,
  itemActionPresenceDetails,
  PRESENCE_OPERATIONS,
  stageActionPolicy,
  transitionPresenceDetails,
  type EffectivePolicy,
} from "../workflow-policy/policy.js";
import {
  captureSecurityBaseline,
  runScopedSecurityReview,
  resolveSecurityExecutionRoot,
  type SecurityReviewReport,
} from "../security/scoped-review.js";
import {
  isUsableBaselineRef,
  stageItemBaseline,
  stageItemReview,
  stagedSnapshotWrites,
  clearStagedSnapshotWrites,
  summarizeSecurityReview,
  type SecurityReviewSummary,
} from "../security/snapshot-store.js";
import { loadAgents } from "../agents/service.js";
import { executorSupports } from "../agents/runtime-binding.js";
import { isMcpActor, resolveClaimActor, resolveOperationActor } from "./operation-actor.js";
import { validateExecutionUsage, type ExecutionUsage } from "../usage/execution-usage.js";

/**
 * Transport that carried the operation, for audit entries. The concrete client
 * (e.g. "mcp:Visual Studio Code") stays in `details.by`.
 */
function auditAdapter(actor: string | undefined): "mcp" | "cli" {
  return isMcpActor(actor) ? "mcp" : "cli";
}

// An `mcp:<client>` actor becomes a role in one place only: operation-actor.ts
// (ITEM-90). The claim and every later operation use it.

function resolveDestinationRuntimeBinding(
  workspaceRoot: string,
  roleId: string,
  target: NonNullable<
    ReturnType<typeof resolveActiveFlow>["flow"]
  >["stages"][number],
  manifest: ReturnType<typeof loadHarness>,
): AgentRuntimeBinding | null {
  const executorRegistry = manifest?.executors;
  if (!executorRegistry?.executors.length) return null;
  const agents = loadAgents(workspaceRoot);
  const identities = new Map(
    agents.agents.map((identity) => [identity.id, identity]),
  );
  const executors = new Map(
    executorRegistry.executors.map((executor) => [executor.id, executor]),
  );
  const role = target.roles.find((candidate) => candidate.id === roleId);
  const preferences = [
    ...(target.preferredExecutor ? [target.preferredExecutor] : []),
    ...(executorRegistry.stageExecutorPreferences[target.id] ?? []),
    ...(executorRegistry.stageExecutorPreferences[roleId] ?? []),
  ];
  const preferenceIndex = new Map(
    [...new Set(preferences)].map((executorId, index) => [executorId, index]),
  );
  const roleCapabilities = role?.capabilities ?? [];
  const candidates = (agents.runtimeBindings ?? []).filter((binding) => {
    if (binding.roleId !== roleId || !binding.stageIds.includes(target.id))
      return false;
    const identity = identities.get(binding.identityId);
    if (!identity || !identity.stageBindings.includes(target.id)) return false;
    const roles = identity.roleIds?.length ? identity.roleIds : [identity.role];
    if (!roles.includes(roleId)) return false;
    const executor = executors.get(binding.executorId);
    if (
      !executor ||
      !roleCapabilities.every(
        (capability) =>
          binding.capabilities.includes(capability) &&
          executorSupports(executor, capability),
      )
    )
      return false;
    return true;
  });
  candidates.sort((left, right) => {
    const leftPreference =
      preferenceIndex.get(left.executorId) ?? Number.MAX_SAFE_INTEGER;
    const rightPreference =
      preferenceIndex.get(right.executorId) ?? Number.MAX_SAFE_INTEGER;
    const leftPriority =
      executors.get(left.executorId)?.priority ?? Number.MAX_SAFE_INTEGER;
    const rightPriority =
      executors.get(right.executorId)?.priority ?? Number.MAX_SAFE_INTEGER;
    return (
      leftPreference - rightPreference ||
      leftPriority - rightPriority ||
      left.id.localeCompare(right.id)
    );
  });
  return candidates[0] ?? null;
}

function resolveClaimRuntimeBinding(
  workspaceRoot: string,
  roleId: string,
  executorId: string,
  stageId: string,
  identityId?: string,
): AgentRuntimeBinding | null {
  const registry = loadAgents(workspaceRoot);
  return (
    (registry.runtimeBindings ?? []).find(
      (binding) =>
        binding.roleId === roleId &&
        binding.executorId === executorId &&
        binding.stageIds.includes(stageId) &&
        (!identityId || binding.identityId === identityId),
    ) ?? null
  );
}

export type OperationOutcome = "accepted" | "rejected" | "approval-required";

export interface OperationResult {
  outcome: OperationOutcome;
  auditId: string;
  beforeRevision: string;
  afterRevision: string;
  reasonCode: string;
  reason: string;
  recoveryActions?: string[];
  /** Refusals only: the exact command to run next (AC4). */
  nextCommand?: string;
  /** Refusals only: the next step belongs to a human, not to the agent. */
  humanRequired?: boolean;
  nextDirection: AgentDirectionSnapshot;
  /** ITEM-92: what is pending after the operation; the compact response and the idempotency store keep this instead of the direction. */
  next?: OperationNext;
  validation?: ValidationSummary;
  securityReview?: SecurityReviewReport;
  /** ITEM-88: what audit and the idempotency store keep of a security review; the report is in its file. */
  securitySummary?: SecurityReviewSummary;
  /** ITEM-172: what `run_gate_checks` ran, with the folder shown without the person's home. */
  gateChecks?: GateCheckRecord;
  createdItem?: Pick<Item, "id" | "description" | "stage" | "spec">;
  linkedSpec?: string;
  /** ITEM-71: what 
ext_work handed out. */
  work?: {
    itemId: string;
    stage: string;
    /** The 
eady stage the item was pulled from, when it was. */
    pulledFrom?: string;
    order: PullOrder;
  };
  /** ITEM-71: why 
ext_work handed nothing out. */
  blocked?: {
    queued: number;
    claimed: string[];
    dependencies: string[];
    handoff: string[];
    wip: Array<{ stageId: string; limit: number; occupants: string[]; waiting: string[] }>;
  };
}

interface OperationContext {
  expectedRevision: string;
  reason: string;
  actor?: string;
  idempotencyKey?: string;
  /**
   * ITEM-69: the human an agent acts for under `agent: on-request`. The CLI
   * fills it with the local identity; the MCP takes it as a parameter. The
   * engine checks it is the local identity, but cannot prove the human asked.
   */
  onBehalfOf?: string;
  /** Signed proof of human presence, required where the policy says `presence: required`. */
  proof?: SignedOperationProof;
}

export interface CompleteAcInput extends OperationContext {
  itemId: string;
  acId: string;
  evidence: string[];
  executorId?: string;
  runId?: string;
}

export interface MigrateRunWorkflowInput extends OperationContext {
  runId: string;
  toWorkflowVersionId: string;
  toStageId: string;
  expectedRunRevision: number;
  proof?: SignedOperationProof;
}

export interface RunValidationInput extends OperationContext {
  itemId?: string;
  runId?: string;
  executorId?: string;
}

export interface RunGateChecksInput extends Omit<OperationContext, "idempotencyKey"> {
  itemId: string;
  executorId: string;
  /** Folder of the code to check: the caller's own checkout. */
  codeRoot: string;
}

export interface RequestTransitionInput extends OperationContext {
  itemId: string;
  targetStageId: string;
  /** Explicit human override for administrative transitions with pending ACs. */
  force?: boolean;
}

export interface RequestPassageInput extends HandoffInput {
  /** Omit to resolve the destination from the item's active workflow version. */
  targetStageId?: string;
  runId?: string;
}

export interface ClaimOperationInput extends OperationContext {
  itemId: string;
  executorId: string;
  capability: string;
  ttlMinutes?: number;
}

export interface ExecutionEventInput extends OperationContext {
  itemId: string;
  executorId: string;
  status: "started" | "heartbeat" | "succeeded" | "failed";
  message?: string;
  recovery?: "retry" | "release" | "handoff" | "human";
  errorCode?: string;
  /** ITEM-93: real token usage reported by an adapter without hooks. */
  usage?: ExecutionUsage;
}

export interface EvidenceInput extends OperationContext {
  itemId: string;
  executorId: string;
  evidence: Array<{
    kind: "diff" | "file" | "command" | "test" | "artifact";
    value: string;
    source: string;
    observedAt?: string;
    sha256?: string;
    exitCode?: number;
  }>;
}
export interface SecurityReviewInput extends OperationContext {
  itemId: string;
  executorId: string;
}
export interface HandoffEvidence {
  kind: "diff" | "file" | "command" | "test" | "artifact";
  value: string;
  source: string;
  observedAt?: string;
  sha256?: string;
}
export interface HandoffInput extends OperationContext {
  itemId: string;
  to: string;
  summary: string;
  evidence: Array<string | HandoffEvidence>;
  executorId: string;
  ttlMinutes?: number;
}

export interface GateDecisionInput extends OperationContext {
  itemId: string;
  decision: "approve" | "request-changes" | "reject";
}

/** A reviewer sends an item back with explicit, durable acceptance criteria. */
export interface RequestReworkInput extends OperationContext {
  itemId: string;
  /** ITEM-104: the executor that holds the claim; an agent must name it. */
  executorId?: string;
  acceptanceCriteria: Array<{ id?: string; description: string }>;
}

export interface ReleaseClaimInput extends OperationContext {
  itemId: string;
}

export interface RollbackHandoffInput extends OperationContext {
  itemId: string;
}

/** A human starts work from Backlog; the first agent receives a durable handoff. */
export interface ActivateWorkInput extends OperationContext {
  itemId: string;
}

export interface CreateItemInput extends OperationContext {
  id?: string;
  description: string;
  stage?: string;
  spec?: string;
  runId?: string;
  executorId?: string;
  /** Where an imported item came from (ITEM-11 AC3: imports create through this operation). */
  source?: "github" | "linear";
  sourceUrl?: string;
}
export interface LinkItemSpecInput extends OperationContext {
  itemId: string;
  specId: string;
  runId: string;
  executorId: string;
}
export interface UpdateItemInput extends OperationContext {
  itemId: string;
  description?: string;
  tasks?: Array<{ id: string; description: string; done: boolean }>;
}
export interface DeleteItemInput extends OperationContext {
  itemId: string;
}
export interface ReclaimExpiredClaimsInput extends OperationContext {
  actor: string;
  itemId?: string;
}

export const ACTIVE_HEARTBEAT_WINDOW_MS = 90_000;
export function hasLiveClaim(
  item:
    | Partial<
        Pick<
          Item,
          "claimedBy" | "claimExpiresAt" | "activityStatus" | "lastHeartbeatAt"
        >
      >
    | null
    | undefined,
  now = Date.now(),
): boolean {
  if (
    !item?.claimedBy ||
    (item.activityStatus !== "started" && item.activityStatus !== "heartbeat")
  )
    return false;
  const expires = item.claimExpiresAt
    ? Date.parse(item.claimExpiresAt)
    : Number.NaN;
  const heartbeat = item.lastHeartbeatAt
    ? Date.parse(item.lastHeartbeatAt)
    : Number.NaN;
  return (
    Number.isFinite(expires) &&
    expires > now &&
    Number.isFinite(heartbeat) &&
    heartbeat <= now &&
    now - heartbeat <= ACTIVE_HEARTBEAT_WINDOW_MS
  );
}
function evidenceKind(value: string): "file" | "command" {
  const absolute =
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("/") ||
    value.startsWith("\\");
  const traversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
  // Commands commonly contain package paths. Treat a slash as a file only
  // when the value is path-shaped (no whitespace), or is absolute/traversal.
  return absolute || traversal || (value.includes("/") && !/\s/.test(value))
    ? "file"
    : "command";
}

interface IdempotencyRecord {
  fingerprint: string;
  /** ITEM-92: when the direction of the first answer was generated; a replay of an unchanged workspace rebuilds an identical direction. */
  directionGeneratedAt?: string;
  result: Omit<OperationResult, "nextDirection"> & {
    nextDirection?: AgentDirectionSnapshot;
  };
}
/** ITEM-92: the store keeps the compact form of a result, never the direction. */
function idempotencyRecordFor(
  input: OperationContext,
  value: OperationResult,
): IdempotencyRecord {
  const { nextDirection, ...compact } = value;
  return {
    fingerprint: inputFingerprint(input),
    directionGeneratedAt: nextDirection?.generatedAt,
    result: compact,
  };
}
function inputFingerprint(input: OperationContext): string {
  return createHash("sha256")
    .update(JSON.stringify(input, Object.keys(input).sort()))
    .digest("hex");
}
// Only reads the run/item selectors from the input, so the revision and
// reason of OperationContext are optional here: callers that compute the
// revision itself (e.g. the board's passage route) have no revision yet.
// Exported so callers send the same revision the operation will compare.
export function directionForOperation(
  root: string,
  input: Partial<OperationContext> & {
    itemId?: string;
    id?: string;
    runId?: string;
  },
): AgentDirectionSnapshot {
  // ITEM-39: one canonical direction. With an active Run this is the
  // *assigned* Run direction (what the claim returns and `letra direction
  // --run/--item` show), no longer the bare Run direction that only the
  // operations used.
  const runId =
    "runId" in input && typeof input.runId === "string" ? input.runId : undefined;
  const itemId =
    "itemId" in input && typeof input.itemId === "string"
      ? input.itemId
      : "id" in input && typeof input.id === "string"
        ? input.id
        : undefined;
  return resolveOperationDirection(root, { runId, itemId });
}

export function directionForRunAwareOperation(
  root: string,
  input: Partial<OperationContext> & {
    itemId: string;
    runId?: string;
    executorId?: string;
  },
): AgentDirectionSnapshot {
  const requestedRunId = input.runId;
  const runs = readExecutionRuns(root).runs;
  const run = requestedRunId
    ? runs.find((candidate) => candidate.id === requestedRunId)
    : runs.filter(
          (candidate) =>
            candidate.itemId === input.itemId &&
            isRunActiveForDirection(candidate),
        ).length === 1
      ? runs.find(
          (candidate) =>
            candidate.itemId === input.itemId &&
            isRunActiveForDirection(candidate),
        )
      : undefined;
  // ITEM-39: the executor is not part of the compared direction. Filtering
  // by it here threw RUN_UNAUTHORIZED (an unhandled crash) when another
  // executor called the passage; the passage's own claim check refuses that
  // case cleanly with CLAIM_REQUIRED.
  if (run) return resolveOperationDirection(root, { runId: run.id });
  return directionForOperation(root, input);
}

function validationDirectionForOperation(
  root: string,
  input: RunValidationInput,
): AgentDirectionSnapshot {
  if (input.runId)
    return resolveDirection(root, {
      runId: input.runId,
      executorId: input.executorId,
    });
  return directionForOperation(root, input);
}
async function withWorkspaceWriteLock<T>(
  root: string,
  action: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operationalStore(root).exclusive(action);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.startsWith("WORKSPACE_TRANSACTION_BUSY") ||
        attempt >= 39
      )
        throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }
}
function replayIdempotent(
  root: string,
  input: OperationContext,
): OperationResult | null {
  if (!input.idempotencyKey?.trim()) return null;
  try {
    const store = operationalStore(root);
    const record = store.apply({
      decide: () => ({ result: store.recall(input.idempotencyKey!) as IdempotencyRecord | null }),
    });
    if (!record) return null;
    if (record.fingerprint !== inputFingerprint(input))
      return rejected(
        root,
        directionForOperation(root, input),
        "IDEMPOTENCY_KEY_CONFLICT",
        "A chave idempotente já foi usada por outra operação.",
        input,
        { operation: "idempotency" },
      );
    return {
      ...record.result,
      nextDirection: replayDirection(root, input, record.directionGeneratedAt),
    };
  } catch {
    return null;
  }
}
/**
 * ITEM-92: the store holds no direction, but the dispatcher reads
 * `nextDirection` from the domain result, also on a replay. It is rebuilt from
 * the current direction; the compact response (revision, `next`) comes from
 * the stored record, so a replay prints what the first call printed.
 */
function replayDirection(
  root: string,
  input: OperationContext,
  generatedAt?: string,
): AgentDirectionSnapshot {
  try {
    const direction = directionForOperation(root, input);
    return generatedAt ? { ...direction, generatedAt } : direction;
  } catch {
    return undefined as unknown as AgentDirectionSnapshot;
  }
}
function rememberIdempotent(
  root: string,
  input: OperationContext,
  value: OperationResult,
): OperationResult {
  if (!input.idempotencyKey?.trim()) return value;
  operationalStore(root).apply({
    decide: () => ({
      result: undefined,
      remember: { key: input.idempotencyKey!, record: idempotencyRecordFor(input, value) },
    }),
  });
  return value;
}

export function activityOperation(
  root: string,
  itemId?: string,
): AgentDirectionSnapshot["item"] {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const direction = itemId
    ? resolveAgentDirection(workspaceRoot, itemId)
    : resolveAgentDirection(workspaceRoot);
  if (!itemId) return direction.item;
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find((candidate) => candidate.id === itemId);
  return item
    ? ({ ...item, spec: item.spec ?? null } as AgentDirectionSnapshot["item"])
    : null;
}

export async function createItemOperation(
  root: string,
  input: CreateItemInput,
): Promise<OperationResult> {
  return withWorkspaceWriteLock(root, () =>
    createItemOperationLocked(root, input),
  );
}

async function createItemOperationLocked(
  root: string,
  input: CreateItemInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const run = input.runId
    ? readExecutionRuns(workspaceRoot).runs.find(
        (candidate) => candidate.id === input.runId,
      )
    : undefined;
  const before = run
    ? resolveOperationDirection(workspaceRoot, { runId: run.id })
    : resolveOperationDirection(workspaceRoot, {});
  const subject = { itemId: input.id, operation: "create_item" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Criação de item exige identidade do actor.",
      input,
      subject,
    );
  if (!input.description?.trim())
    return rejected(
      workspaceRoot,
      before,
      "DESCRIPTION_REQUIRED",
      "A descrição do item não pode ficar vazia.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  if (!workflow)
    return rejected(
      workspaceRoot,
      before,
      "WORKFLOW_NOT_FOUND",
      "Workflow não encontrado.",
      input,
      subject,
    );
  const requestedItemId = input.id === undefined ? undefined : input.id.trim();
  if (requestedItemId !== undefined && !requestedItemId)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_ID_INVALID",
      "Quando informado, o ID não pode ficar vazio.",
      input,
      subject,
    );
  const nextNumericId =
    workflow.items.reduce((max, item) => {
      const match = item.id.match(/^ITEM-(\d+)$/);
      return match ? (BigInt(match[1]!) > max ? BigInt(match[1]!) : max) : max;
    }, 0n) + 1n;
  const itemId = requestedItemId ?? `ITEM-${nextNumericId}`;
  if (!/^ITEM-[1-9]\d*$/.test(itemId))
    return rejected(
      workspaceRoot,
      before,
      "ITEM_ID_INVALID",
      "O ID deve seguir o formato ITEM-<número inteiro positivo>.",
      input,
      subject,
    );
  const existing = workflow.items.find((item) => item.id === itemId);
  if (existing)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_EXISTS",
      `O item ${itemId} já existe no estágio ${existing.stage}; nenhum dado foi alterado.`,
      input,
      { itemId, operation: "create_item" },
    );
  // ITEM-73: the stages are the published definition's; the copy in workflow.json answers only when there is none.
  const declaredFlow = resolveActiveFlow(workspaceRoot).flow;
  const knownStages: readonly StageKind[] = declaredFlow?.stages ?? workflow.stages;
  const entryStageId = entryStage(knownStages)?.id;
  const stage = input.stage ?? entryStageId;
  if (!stage || !knownStages.some((candidate) => candidate.id === stage))
    return rejected(
      workspaceRoot,
      before,
      "STAGE_NOT_FOUND",
      "O estágio solicitado não existe no workflow configurado.",
      input,
      subject,
    );
  // Creating an item is entering its stage: the published version's policy
  // for `create` in that stage decides, else the stage's `actors` (ADR D6).
  const targetStage = declaredFlow?.stages.find((candidate) => candidate.id === stage);
  // ADR D3: the `ready` queue is entered only by the commitment transition.
  const commitment = commitmentRefusal(targetStage, false, "criação de item");
  if (commitment)
    return rejectedByPolicy(workspaceRoot, before, commitment, input, subject, {
      nextCommand: "letra flow backlog list",
    });
  const createPolicy = stageActionPolicy(targetStage, "create");
  const refusal = policyRefusal(
    workspaceRoot,
    createPolicy,
    { actor: input.actor, onBehalfOf: input.onBehalfOf, proof: input.proof },
    {
      operation: PRESENCE_OPERATIONS.create,
      details: itemActionPresenceDetails({
        itemId: input.id ?? null,
        stage: input.stage ?? null,
        expectedRevision: input.expectedRevision,
      }),
    },
  );
  if (refusal)
    return rejectedByPolicy(
      workspaceRoot,
      before,
      refusal,
      input,
      subject,
      // Retrying under the caller's own identity needs no human; the backlog
      // command resolves that identity itself (it only creates in the first stage).
      refusal.reasonCode === "ACTOR_IDENTITY_MISMATCH" &&
        stage === entryStageId
        ? { nextCommand: `letra flow backlog add ${shellArg(input.description.trim())}` }
        : {},
    );
  const specId = input.spec?.trim() || undefined;
  if (specId) {
    if (!/^[a-zA-Z0-9._-]+$/.test(specId))
      return rejected(
        workspaceRoot,
        before,
        "SPEC_ID_INVALID",
        "O nome da spec contém caracteres inválidos.",
        input,
        subject,
      );
    let specPath: string;
    try {
      specPath = createWorkspaceBoundary(getLetraDir(workspaceRoot)).assertPath(
        join(getLetraDir(workspaceRoot), "specs", specId, "spec.md"),
      );
    } catch {
      return rejected(
        workspaceRoot,
        before,
        "SPEC_PATH_INVALID",
        "O caminho da spec está fora do workspace permitido.",
        input,
        subject,
      );
    }
    if (!existsSync(specPath))
      return rejected(
        workspaceRoot,
        before,
        "SPEC_NOT_FOUND",
        `A spec ${specId} não existe no workspace.`,
        input,
        subject,
      );
  }
  const item: Item = {
    id: itemId,
    description: input.description.trim(),
    stage,
    createdAt: new Date().toISOString(),
    tasks: [],
    ...(specId ? { spec: specId } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.sourceUrl?.trim() ? { sourceUrl: input.sourceUrl.trim() } : {}),
  };
  workflow.items.push(item);
  workflow.updatedAt = new Date().toISOString();
  if (specId) {
    workflow.specLinks ??= {};
    workflow.specLinks[specId] ??= { path: `specs/${specId}/spec.md` };
  }
  let write: Awaited<ReturnType<typeof writeWorkflow>>;
  try {
    write = await writeWorkflow(workspaceRoot, {
      workflow,
      source: "mcp-create-item",
      itemId: run?.itemId ?? item.id,
      skipAdapters: true,
      skipEngine: true,
      skipSitrep: true,
      skipLog: true,
      quiet: true,
      expectedRevision: before.revision,
    });
  } catch {
    return rejected(
      workspaceRoot,
      before,
      "ITEM_WRITE_FAILED",
      "Não foi possível persistir o novo item; nenhuma confirmação de sucesso foi emitida.",
      input,
      subject,
    );
  }
  if (!write.ok) {
    const nowWorkflow = loadWorkflow(workspaceRoot);
    const collision = nowWorkflow?.items.find(
      (candidate) => candidate.id === itemId,
    );
    if (collision)
      return rejected(
        workspaceRoot,
        before,
        "ITEM_EXISTS",
        `O item ${itemId} já foi criado por outra requisição; nenhum dado foi sobrescrito.`,
        input,
        { itemId, operation: "create_item" },
      );
    return rejected(
      workspaceRoot,
      before,
      write.error?.startsWith("DIRECTION_STALE")
        ? "DIRECTION_STALE"
        : "ITEM_WRITE_FAILED",
      write.error ?? "Falha ao criar item.",
      input,
      subject,
    );
  }
  const after = run
    ? resolveOperationDirection(workspaceRoot, { runId: run.id })
    : resolveOperationDirection(workspaceRoot, {});
  const entry = audit(workspaceRoot, "item_move", before, {
    outcome: "accepted",
    reasonCode: "ITEM_CREATED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      createdItemId: item.id,
      requestedSpec: specId ?? null,
      ...delegationDetails(workspaceRoot, input, createPolicy),
    },
  });
  return rememberIdempotent(workspaceRoot, input, {
    ...result(
      before,
      entry.id,
      "accepted",
      "ITEM_CREATED",
      `Item ${item.id} criado no estágio ${stage}.`,
      after,
    ),
    createdItem: {
      id: item.id,
      description: item.description,
      stage: item.stage,
      spec: item.spec,
    },
  });
}

export async function linkItemSpecOperation(
  root: string,
  input: LinkItemSpecInput,
): Promise<OperationResult> {
  return withWorkspaceWriteLock(root, () =>
    linkItemSpecOperationLocked(root, input),
  );
}

async function linkItemSpecOperationLocked(
  root: string,
  input: LinkItemSpecInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const run = readExecutionRuns(workspaceRoot).runs.find(
    (candidate) => candidate.id === input.runId,
  );
  // ITEM-40: the operation's direction, with no executor filter. Filtering by
  // the executor threw RUN_UNAUTHORIZED for another executor; the checks below
  // (active Run, executor binding, claim) refuse that case cleanly.
  const before =
    run && isRunActiveForDirection(run)
      ? directionForOperation(workspaceRoot, { runId: run.id })
      : resolveAgentDirection(workspaceRoot, input.itemId);
  const subject = { itemId: input.itemId, operation: "link_item_spec" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (
    !run ||
    run.status !== "running" ||
    run.itemId !== input.itemId ||
    run.binding.executorId !== input.executorId ||
    before.item?.id !== input.itemId
  )
    return activeRunRequired(workspaceRoot, before, "Vincular spec por agente exige a Run ativa do item e do executor.", input, subject);
  const resolvedActor = resolveOperationActor(
    workspaceRoot,
    input.actor ?? "",
    before.item,
    input.executorId,
  );
  const expires = before.item?.claimExpiresAt
    ? Date.parse(before.item.claimExpiresAt)
    : Number.NaN;
  if (
    !before.item ||
    before.item.claimedBy !== resolvedActor ||
    before.item.claimExecutorId !== input.executorId ||
    !Number.isFinite(expires) ||
    expires <= Date.now()
  )
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_REQUIRED",
      "O agente precisa possuir um claim vigente para vincular a spec.",
      input,
      subject,
    );
  if (!/^[a-zA-Z0-9._-]+$/.test(input.specId))
    return rejected(
      workspaceRoot,
      before,
      "SPEC_ID_INVALID",
      "O nome da spec contém caracteres inválidos.",
      input,
      subject,
    );
  let specPath: string;
  try {
    specPath = createWorkspaceBoundary(getLetraDir(workspaceRoot)).assertPath(
      join(getLetraDir(workspaceRoot), "specs", input.specId, "spec.md"),
    );
  } catch {
    return rejected(
      workspaceRoot,
      before,
      "SPEC_PATH_INVALID",
      "O caminho da spec está fora do workspace permitido.",
      input,
      subject,
    );
  }
  if (!existsSync(specPath))
    return rejected(
      workspaceRoot,
      before,
      "SPEC_NOT_FOUND",
      `A spec ${input.specId} não existe no workspace.`,
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "O item informado não existe.",
      input,
      subject,
    );
  if (item.spec === input.specId) {
    const entry = audit(workspaceRoot, "item_move", before, {
      outcome: "accepted",
      reasonCode: "SPEC_ALREADY_LINKED",
      reason: input.reason,
      actor: input.actor,
      itemId: item.id,
      details: { specId: input.specId, executorId: input.executorId },
    });
    return rememberIdempotent(workspaceRoot, input, {
      ...result(
        before,
        entry.id,
        "accepted",
        "SPEC_ALREADY_LINKED",
        `A spec ${input.specId} já está vinculada ao item ${input.itemId}.`,
        before,
      ),
      linkedSpec: input.specId,
    });
  }
  item.spec = input.specId;
  workflow.specLinks ??= {};
  workflow.specLinks[input.specId] ??= {
    path: `specs/${input.specId}/spec.md`,
  };
  workflow.updatedAt = new Date().toISOString();
  const writeRevision = resolveOperationDirection(workspaceRoot, { runId: run.id }).revision;
  let write: Awaited<ReturnType<typeof writeWorkflow>>;
  try {
    write = await writeWorkflow(workspaceRoot, {
      workflow,
      source: "mcp-link-item-spec",
      itemId: item.id,
      skipAdapters: true,
      skipEngine: true,
      skipSitrep: true,
      skipLog: true,
      quiet: true,
      expectedRevision: writeRevision,
    });
  } catch {
    return rejected(
      workspaceRoot,
      before,
      "SPEC_LINK_FAILED",
      "Não foi possível persistir o vínculo da spec; nenhuma confirmação de sucesso foi emitida.",
      input,
      subject,
    );
  }
  if (!write.ok)
    return rejected(
      workspaceRoot,
      before,
      write.error?.startsWith("DIRECTION_STALE")
        ? "DIRECTION_STALE"
        : "SPEC_LINK_FAILED",
      write.error ?? "Falha ao vincular spec.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, { runId: run.id });
  const entry = audit(workspaceRoot, "item_move", before, {
    outcome: "accepted",
    reasonCode: "SPEC_LINKED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: { specId: input.specId, executorId: input.executorId },
  });
  return rememberIdempotent(workspaceRoot, input, {
    ...result(before, entry.id, "accepted", "SPEC_LINKED", input.reason, after),
    linkedSpec: input.specId,
  });
}

export async function updateItemOperation(
  root: string,
  input: UpdateItemInput,
): Promise<OperationResult> {
  return withWorkspaceWriteLock(root, () =>
    updateItemOperationLocked(root, input),
  );
}

async function updateItemOperationLocked(
  root: string,
  input: UpdateItemInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "update_item" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Alteração de item exige identidade do actor.",
      input,
      subject,
    );
  if (input.description !== undefined && !input.description.trim())
    return rejected(
      workspaceRoot,
      before,
      "DESCRIPTION_REQUIRED",
      "A descrição do item não pode ficar vazia.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  // Editing an item is acting in the stage it is in: the same `actors` policy
  // that decides who may create there decides who may edit there (ADR D1–D3).
  // The definition comes from the published version, not the stages copy.
  const currentStage = resolveActiveFlow(workspaceRoot).flow?.stages.find(
    (candidate) => candidate.id === item.stage,
  );
  const updatePolicy = stageActionPolicy(currentStage, "update");
  const refusal = policyRefusal(
    workspaceRoot,
    updatePolicy,
    { actor: input.actor, onBehalfOf: input.onBehalfOf, proof: input.proof },
    {
      operation: PRESENCE_OPERATIONS.update,
      details: itemActionPresenceDetails({
        itemId: item.id,
        expectedRevision: input.expectedRevision,
      }),
    },
  );
  if (refusal)
    return rejectedByPolicy(
      workspaceRoot,
      before,
      refusal,
      input,
      subject,
      // A forged human identity is fixed by the caller alone, retrying under
      // its own identity; a human-only stage keeps the default humanRequired.
      refusal.reasonCode === "ACTOR_IDENTITY_MISMATCH"
        ? {
            nextCommand: `letra operation update-item ${shellArg(item.id)} --description ${shellArg(input.description?.trim() ?? item.description)} --expected-revision ${before.revision} --reason ${shellArg(input.reason)}`,
          }
        : {},
    );
  if (input.description !== undefined) item.description = input.description.trim();
  if (input.tasks !== undefined) item.tasks = input.tasks;
  workflow.updatedAt = new Date().toISOString();
  const write = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "web-ui",
    itemId: item.id,
    skipSitrep: true,
    quiet: true,
    expectedRevision: before.revision,
  });
  if (!write.ok)
    return rejected(
      workspaceRoot,
      before,
      write.error?.startsWith("DIRECTION_STALE")
        ? "DIRECTION_STALE"
        : "ITEM_WRITE_FAILED",
      write.error ?? "Falha ao atualizar item.",
      input,
      subject,
    );
  // ITEM-40: the direction the next operation compares (the item's, or its
  // Run's), not the workspace's; `before` above is resolved the same way.
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "item_move", before, {
    outcome: "accepted",
    reasonCode: "ITEM_UPDATED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: delegationDetails(workspaceRoot, input, updatePolicy),
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "ITEM_UPDATED", input.reason, after),
  );
}

export async function deleteItemOperation(
  root: string,
  input: DeleteItemInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "delete_item" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  // writeWorkflow compares the workspace direction (the removed item is not
  // primary); capture it now, together with the item revision just checked.
  const workspaceRevision = resolveOperationDirection(workspaceRoot, {}).revision;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Remoção de item exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const index =
    workflow?.items.findIndex((candidate) => candidate.id === input.itemId) ??
    -1;
  if (!workflow || index < 0)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  // ITEM-69: removing is an action of the item's current stage, governed by
  // the published version's `delete` policy (else the stage's `actors`).
  const deletePolicy = stageActionPolicy(
    resolvedStage(workspaceRoot, workflow.items[index]!.stage, input.itemId),
    "delete",
  );
  const deleteRefusal = policyRefusal(
    workspaceRoot,
    deletePolicy,
    { actor: input.actor, onBehalfOf: input.onBehalfOf, proof: input.proof },
    {
      operation: PRESENCE_OPERATIONS.delete,
      details: itemActionPresenceDetails({
        itemId: input.itemId,
        expectedRevision: input.expectedRevision,
      }),
    },
  );
  if (deleteRefusal)
    return rejectedByPolicy(workspaceRoot, before, deleteRefusal, input, subject);
  workflow.items.splice(index, 1);
  workflow.updatedAt = new Date().toISOString();
  const write = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "web-ui",
    skipSitrep: true,
    quiet: true,
    expectedRevision: workspaceRevision,
  });
  if (!write.ok)
    return rejected(
      workspaceRoot,
      before,
      write.error?.startsWith("DIRECTION_STALE")
        ? "DIRECTION_STALE"
        : "ITEM_WRITE_FAILED",
      write.error ?? "Falha ao remover item.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "item_move", before, {
    outcome: "accepted",
    reasonCode: "ITEM_DELETED",
    reason: input.reason,
    actor: input.actor,
    itemId: input.itemId,
    details: delegationDetails(workspaceRoot, input, deletePolicy),
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "ITEM_DELETED", input.reason, after),
  );
}

export async function submitEvidenceOperation(
  root: string,
  input: EvidenceInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "submit_evidence" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  const item = loadWorkflow(workspaceRoot)?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const resolvedEvidenceActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  const evidenceExpired =
    !item?.claimExpiresAt ||
    !Number.isFinite(Date.parse(item.claimExpiresAt)) ||
    Date.now() >= Date.parse(item.claimExpiresAt);
  const ownsClaim =
    Boolean(item?.claimedBy) &&
    item?.claimedBy === resolvedEvidenceActor &&
    item?.claimExecutorId === input.executorId;
  if (!item || !ownsClaim || evidenceExpired)
    return rejected(
      workspaceRoot,
      before,
      // Only the caller's own lapsed lease is "expired"; no claim, or someone
      // else's, is a missing claim (it used to read as CLAIM_EXPIRED).
      ownsClaim && evidenceExpired ? "CLAIM_EXPIRED" : "CLAIM_REQUIRED",
      "A evidência exige claim vigente, com actor, executor e lease válido.",
      input,
      subject,
    );
  const boundary = createWorkspaceBoundary(
    resolveWorkspaceRoot(root).workspaceDir,
  );
  for (const evidence of input.evidence) {
    if (!evidence.source?.trim() || !evidence.value?.trim())
      return rejected(
        workspaceRoot,
        before,
        "EVIDENCE_INVALID",
        "Evidência exige origem e valor.",
        input,
        subject,
      );
    if (
      evidence.kind === "file" ||
      evidence.kind === "diff" ||
      evidence.kind === "artifact"
    ) {
      try {
        const path = boundary.assertPath(evidence.value);
        if (existsSync(path) && statSync(path).isSymbolicLink())
          throw new Error("symlink");
      } catch {
        return rejected(
          workspaceRoot,
          before,
          "EVIDENCE_PATH_OUTSIDE_WORKSPACE",
          "Path da evidência fora do workspace autorizado.",
          input,
          subject,
        );
      }
    }
  }
  const entry = audit(workspaceRoot, "agent_execution_event", before, {
    outcome: "accepted",
    reasonCode: "EVIDENCE_ACCEPTED",
    reason: input.reason,
    actor: input.actor,
    itemId: input.itemId,
    details: {
      executorId: input.executorId,
      evidence: input.evidence.map((e) => ({
        ...e,
        observedAt: e.observedAt ?? new Date().toISOString(),
        sha256: e.sha256 ?? createHash("sha256").update(e.value).digest("hex"),
      })),
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "EVIDENCE_ACCEPTED",
      input.reason,
      directionForOperation(workspaceRoot, input),
    ),
  );
}

export async function requestHandoffOperation(
  root: string,
  input: HandoffInput,
): Promise<OperationResult> {
  return requestPassageOperation(root, input);
}
function audit(
  root: string,
  action: LogAction,
  direction: AgentDirectionSnapshot,
  input: {
    outcome: OperationOutcome;
    reasonCode: string;
    reason: string;
    actor?: string;
    itemId?: string;
    acId?: string;
    details?: Record<string, unknown>;
  },
) {
  return logEntry(root, action, input.reason, {
    itemId: input.itemId,
    acId: input.acId,
    details: {
      adapter: auditAdapter(input.actor),
      by: input.actor ?? "agent:codex",
      revision: direction.revision,
      outcome: input.outcome,
      reasonCode: input.reasonCode,
      ...input.details,
    },
  });
}

function result(
  direction: AgentDirectionSnapshot,
  entryId: string,
  outcome: OperationOutcome,
  reasonCode: string,
  reason: string,
  nextDirection = direction,
  extra: Pick<
    OperationResult,
    "validation" | "securityReview" | "securitySummary"
  > = {},
): OperationResult {
  return {
    outcome,
    auditId: entryId,
    beforeRevision: direction.revision,
    afterRevision: nextDirection.revision,
    reasonCode,
    reason,
    nextDirection,
    next: nextOf(nextDirection),
    ...extra,
  };
}

/**
 * What the caller should run next after a refusal (spec recusas-que-ensinam
 * AC4). `humanRequired` marks steps only a human may take: the command is then
 * one the agent may run (a diagnosis or a query), never one carrying a human
 * identity.
 */
export interface RefusalGuidance {
  nextCommand?: string;
  humanRequired?: boolean;
}

/** Default next step: re-read the direction the operation compared. */
function directionQueryCommand(
  direction: AgentDirectionSnapshot,
  itemId?: string,
): string {
  const runId =
    direction.assignment?.status === "assigned"
      ? direction.assignment.runId
      : undefined;
  if (runId) return `letra direction --run ${runId} --json`;
  const target = itemId ?? direction.item?.id;
  return target
    ? `letra direction --item ${target} --json`
    : "letra direction --json";
}

/**
 * ITEM-35 AC4: a Run only exists for items pinned to a published workflow
 * version. In a workspace without one, ACTIVE_RUN_REQUIRED names that cause and
 * the human command that fixes it, instead of only re-reading the direction.
 */
function activeRunRequired(
  root: string,
  direction: AgentDirectionSnapshot,
  reason: string,
  context: OperationContext,
  subject: { itemId?: string; acId?: string; operation: string },
): OperationResult {
  const unversioned = !listWorkflowDefinitions(root).some(
    (definition) => definition.activeVersionId,
  );
  return unversioned
    ? rejected(
        root,
        direction,
        "ACTIVE_RUN_REQUIRED",
        `${reason} O workspace não tem versão de workflow publicada, então nenhum claim cria Run; um humano publica a versão inicial do template.`,
        context,
        subject,
        { nextCommand: PUBLISH_INITIAL_VERSION_COMMAND, humanRequired: true },
      )
    : rejected(root, direction, "ACTIVE_RUN_REQUIRED", reason, context, subject);
}

/**
 * ITEM-45: a refusal that needs a claim suggests the claim or nothing. When
 * Letra cannot tell which claim, a query of the direction would only send the
 * agent to guess, so these codes never fall back to it.
 */
const CLAIM_REFUSALS = new Set(["CLAIM_REQUIRED", "CLAIM_EXPIRED"]);

function rejected(
  root: string,
  direction: AgentDirectionSnapshot,
  reasonCode: string,
  reason: string,
  context: OperationContext,
  subject: { itemId?: string; acId?: string; operation: string },
  guidance: RefusalGuidance = {},
): OperationResult {
  // ITEM-58 AC3: a refusal must reach the caller even when it cannot be
  // audited (e.g. the workspace lock is still busy); a second throw here used
  // to kill the process with no answer at all.
  let entry: { id: string };
  try {
    entry = audit(root, "agent_operation_rejected", direction, {
      outcome: "rejected",
      reasonCode,
      reason,
      actor: context.actor,
      itemId: subject.itemId,
      acId: subject.acId,
      details: { operation: subject.operation },
    });
  } catch {
    entry = { id: "audit-unavailable:workspace-busy" };
  }
  const derived =
    CLAIM_REFUSALS.has(reasonCode) && !guidance.nextCommand
      ? claimRequiredGuidance(root, direction, context, subject)
      : {};
  const humanRequired =
    guidance.humanRequired ?? HUMAN_ONLY_REFUSALS.has(reasonCode);
  const suggested =
    guidance.nextCommand ??
    derived.nextCommand ??
    (CLAIM_REFUSALS.has(reasonCode)
      ? undefined
      : directionQueryCommand(direction, subject.itemId));
  const recoveryActions = recoveryActionsFor(reasonCode);
  // ITEM-45 AC8: a step that belongs to a human never reaches the agent as a
  // command to run; the human's command stays in the text, with the reason.
  if (humanRequired && guidance.nextCommand)
    recoveryActions.push(`Comando para o humano: ${guidance.nextCommand}`);
  return {
    ...result(direction, entry.id, "rejected", reasonCode, reason),
    recoveryActions,
    nextCommand: humanRequired ? undefined : suggested,
    humanRequired,
  };
}

/** Refusals whose only way forward is a human decision or identity. */
const HUMAN_ONLY_REFUSALS = new Set([
  "HUMAN_APPROVAL_REQUIRED",
  "HUMAN_ACTOR_REQUIRED",
  // Signed operations (gate decision, Run migration) need the human's key.
  "SIGNED_OPERATION_REQUIRED",
  // The workflow reserves the stage for humans.
  "STAGE_HUMAN_ONLY",
  // The workflow declares `presence: required` (ITEM-69).
  "HUMAN_PRESENCE_REQUIRED",
]);

/** A refusal decided by the workflow's policy, with its own `humanRequired`. */
interface PolicyRefusal {
  reasonCode: string;
  reason: string;
  humanRequired?: boolean;
}

/** A `human:` actor matching the local identity (the only verifiable human). */
function isVerifiedLocalHuman(
  workspaceRoot: string,
  actor: string | undefined,
): boolean {
  if (!actor?.startsWith("human:")) return false;
  try {
    assertOperationLevel(workspaceRoot, actor, "local");
    return true;
  } catch {
    return false;
  }
}

/**
 * ITEM-69 (spec zonas-e-politica-por-acao; ADR fila-priorizada D6): who may
 * act, as what kind of delegate and with what supervision is the effective
 * policy the published workflow declares (action, transition or decision,
 * else the stage's `actors`, else `any`). The engine holds no rule of its own
 * about humans versus agents; it only interprets the policy.
 *
 * Order: identity before permission (a claimed human identity must be the
 * local one), then actors, then the on-request delegation, then presence.
 */
function policyRefusal(
  workspaceRoot: string,
  policy: EffectivePolicy,
  input: { actor: string; onBehalfOf?: string; proof?: SignedOperationProof },
  presence: { operation: string; details: unknown },
  options: { legacySignedRefusal?: boolean } = {},
): PolicyRefusal | null {
  const actor = input.actor.trim();
  const isVerifiedHuman = isVerifiedLocalHuman(workspaceRoot, actor);
  // A claimed human identity must be proven, even where the policy admits
  // anyone, or the audit would record a human who never acted. The caller
  // fixes it alone by retrying under its own identity.
  if (actor.startsWith("human:") && !isVerifiedHuman)
    return {
      reasonCode: "ACTOR_IDENTITY_MISMATCH",
      reason: `O actor "${actor}" alega uma identidade humana que não corresponde à identidade local; repita a operação com a sua própria identidade, sem --actor human:...`,
      humanRequired: false,
    };
  const onBehalfOf = isVerifiedHuman
    ? undefined
    : input.onBehalfOf?.trim() || undefined;
  if (onBehalfOf && !isVerifiedLocalHuman(workspaceRoot, onBehalfOf))
    return {
      reasonCode: "ACTOR_IDENTITY_MISMATCH",
      reason: `O onBehalfOf "${onBehalfOf}" não é a identidade humana local; um agente só age a pedido do humano deste workspace.`,
      humanRequired: false,
    };
  if (isVerifiedHuman && !policy.actors.includes("human"))
    return {
      reasonCode: "ACTOR_NOT_ALLOWED",
      reason: `O workflow reserva esta ação a agentes (actors: [${policy.actors.join(", ")}]); o humano "${actor}" não pode executá-la.`,
      humanRequired: false,
    };
  if (!isVerifiedHuman && !policy.actors.includes("agent"))
    return {
      reasonCode: "STAGE_HUMAN_ONLY",
      reason: `O workflow reserva esta ação a humanos (actors: [${policy.actors.join(", ")}]); o actor "${actor}" não pode executá-la.`,
    };
  if (!isVerifiedHuman && policy.agent === "on-request" && !onBehalfOf)
    return {
      reasonCode: "ON_BEHALF_OF_REQUIRED",
      reason:
        "O workflow só admite esta ação de agente a pedido de um humano (agent: on-request); informe onBehalfOf com a identidade humana local. O pedido fica registrado na auditoria, mas o motor não o prova.",
      humanRequired: false,
    };
  if (policy.presence === "required") {
    const signer = isVerifiedHuman ? actor : onBehalfOf;
    try {
      if (!signer) throw new Error("SIGNED_OPERATION_REQUIRED");
      assertSignedOperation(
        workspaceRoot,
        signer,
        presence.operation,
        presence.details,
        input.proof,
      );
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      // ITEM-10: a human gate decision without a declared presence keeps the
      // refusal code its callers already know.
      return options.legacySignedRefusal && !policy.presenceDeclared
        ? {
            reasonCode: "SIGNED_OPERATION_REQUIRED",
            reason: cause,
            humanRequired: true,
          }
        : {
            reasonCode: "HUMAN_PRESENCE_REQUIRED",
            reason: `O workflow exige a presença humana nesta ação (presence: required); falta a prova assinada pelo humano (${cause}). Pelo CLI ele confirma num terminal interativo, fora de agentes; pelo board, a sessão humana assina.`,
            humanRequired: true,
          };
    }
  }
  return null;
}

/** The resolved stage the published version declares for `stageId`. */
function resolvedStage(
  workspaceRoot: string,
  stageId: string,
  itemId?: string,
): ResolvedFlowStage | undefined {
  return resolveActiveFlow(
    workspaceRoot,
    itemId ? { itemId } : undefined,
  ).flow?.stages.find((candidate) => candidate.id === stageId);
}

/**
 * Effective policy of a stage action, for surfaces that must know before
 * calling whether to ask the human to sign (CLI): only where the workflow
 * declares `presence: required` the person is interrupted.
 */
export function effectiveItemActionPolicy(
  root: string,
  input: { action: StageActionName; itemId?: string; stageId?: string },
): EffectivePolicy {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const workflow = loadWorkflow(workspaceRoot);
  const stageId =
    input.stageId ??
    (input.itemId
      ? workflow?.items.find((item) => item.id === input.itemId)?.stage
      : workflow?.stages[0]?.id);
  if (!stageId) return effectivePolicy(undefined, undefined);
  return stageActionPolicy(
    resolvedStage(workspaceRoot, stageId, input.itemId),
    input.action,
  );
}

/**
 * A transition is governed by the policy declared on its edge. An edge
 * without `policy` keeps today's behaviour (AC10): the passage rules decide.
 */
function declaredTransitionPolicy(
  source: ResolvedFlowStage | undefined,
  targetStageId: string,
): EffectivePolicy | null {
  const edge = source?.transitions?.find(
    (transition) => transition.target === targetStageId,
  );
  return edge?.policy ? effectivePolicy(edge.policy, source?.actors) : null;
}

/** Effective policy of the declared edge `item stage → target`, or null when it declares none. */
export function effectiveTransitionPolicy(
  root: string,
  input: { itemId: string; targetStageId: string },
): EffectivePolicy | null {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const item = loadWorkflow(workspaceRoot)?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!item) return null;
  return declaredTransitionPolicy(
    resolvedStage(workspaceRoot, item.stage, item.id),
    input.targetStageId,
  );
}

/**
 * Policy of a human gate decision (ADR D6 as confirmed on 29/11): the one
 * declared on the decision, with the stage's `actors` as fallback; a `type:
 * human` gate means `presence: required` unless declared. An undeclared
 * decision keeps the ITEM-10 rule: only the signature, which an agent cannot
 * give, so the decision stays human.
 */
function gateDecisionPolicyOf(
  stage: ResolvedFlowStage | undefined,
  decision: "approve" | "request-changes" | "reject",
): EffectivePolicy {
  const gate = stage?.gate;
  const declared =
    gate?.type === "human" && gate.blocking
      ? gate.decisionRules?.[decision]?.policy
      : undefined;
  return gate && declared
    ? gateDecisionPolicy(stage, gate, decision)
    : effectivePolicy(undefined, undefined, "required");
}

export function effectiveGateDecisionPolicy(
  root: string,
  input: { itemId: string; decision: "approve" | "request-changes" | "reject" },
): EffectivePolicy {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const item = loadWorkflow(workspaceRoot)?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const stage = item
    ? resolveActiveFlow(workspaceRoot, {
        itemId: item.id,
        workflowVersionId: item.workflowVersionId,
      }).flow?.stages.find((candidate) => candidate.id === item.stage)
    : undefined;
  return gateDecisionPolicyOf(stage, input.decision);
}

/** ADR fila-priorizada D3: only the commitment transition enters a `ready` stage. */
function commitmentRefusal(
  target: Pick<ResolvedFlowStage, "id" | "zone"> | undefined,
  commitment: boolean | undefined,
  how: string,
): PolicyRefusal | null {
  if (target?.zone !== "ready" || commitment === true) return null;
  return {
    reasonCode: "COMMITMENT_TRANSITION_REQUIRED",
    reason: `O estágio "${target.id}" é a fila ready: um item só entra nele pela transição ou decisão de compromisso (commitment: true), não por ${how}.`,
    humanRequired: true,
  };
}

/**
 * Audit fields of the delegation (AC9): under `agent: on-request` the entry
 * keeps the agent as `actor` and names the human as `onBehalfOf`. An
 * autonomous action records no human, and no agent action is ever recorded
 * with a human actor.
 */
function delegationDetails(
  workspaceRoot: string,
  input: { actor?: string; onBehalfOf?: string },
  policy: EffectivePolicy | null,
): Record<string, unknown> {
  const onBehalfOf = input.onBehalfOf?.trim();
  return policy?.agent === "on-request" &&
    onBehalfOf &&
    !isVerifiedLocalHuman(workspaceRoot, input.actor)
    ? { onBehalfOf, delegation: "on-request" }
    : {};
}

/** Rejects with the policy's own code and `humanRequired`. */
function rejectedByPolicy(
  root: string,
  direction: AgentDirectionSnapshot,
  refusal: PolicyRefusal,
  context: OperationContext,
  subject: { itemId?: string; acId?: string; operation: string },
  guidance: RefusalGuidance = {},
): OperationResult {
  return rejected(root, direction, refusal.reasonCode, refusal.reason, context, subject, {
    ...(refusal.humanRequired === undefined
      ? {}
      : { humanRequired: refusal.humanRequired }),
    ...guidance,
  });
}

/**
 * CLAIM_REQUIRED and CLAIM_EXPIRED are raised by many operations; the claim to
 * take follows from the refused operation and the item's stage (ITEM-45): the
 * capability comes from the table in operation-commands.ts, never from
 * `capabilities[0]` of the role (ITEM-91, ITEM-60). When the table has no
 * answer, or the executor is unknown, there is no command.
 */
function claimRequiredGuidance(
  root: string,
  direction: AgentDirectionSnapshot,
  context: OperationContext,
  subject: { itemId?: string; operation: string },
): RefusalGuidance {
  const executorId = (context as { executorId?: unknown }).executorId;
  const item = direction.item;
  const itemId = subject.itemId;
  if (!itemId || !item) return {};
  try {
    const flow = resolveActiveFlow(root, {
      itemId,
      workflowVersionId: item.workflowVersionId ?? undefined,
    }).flow;
    const stage = flow?.stages.find((candidate) => candidate.id === item.stage);
    if (!flow || !stage) return {};
    const target = claimTarget(flow, stage, subject.operation, context.actor);
    if (!target) return {};
    // The claim is known but the executor is not (complete_ac takes it as an
    // option): Letra does not invent one, it sends the agent to the direction.
    if (typeof executorId !== "string" || !executorId.trim())
      return { nextCommand: directionQueryCommand(direction, itemId) };
    return {
      nextCommand: claimCommand(
        itemId,
        target.role,
        target.capability,
        { executorId: executorId.trim(), reason: context.reason },
        direction.revision,
      ),
    };
  } catch {
    return {};
  }
}

function recoveryActionsFor(reasonCode: string): string[] {
  const actions: Record<string, string[]> = {
    TRANSITION_NOT_CONFIGURED: [
      "Consulte as transições da versão vinculada; escolha uma aresta configurada ou solicite revisão humana do workflow.",
    ],
    PENDING_ACCEPTANCE_CRITERIA: [
      "Conclua o AC pendente com evidência ou solicite retrabalho ao reviewer.",
    ],
    BLOCKING_GATE: [
      "Execute o precheck configurado ou solicite a decisão humana do gate; não force a transição.",
    ],
    HUMAN_APPROVAL_REQUIRED: [
      "Aguarde a decisão humana autenticada no gate configurado.",
    ],
    STAGE_HUMAN_ONLY: [
      "Peça ao humano que atue neste estágio, ou use um estágio que o workflow abre a agentes (actors: any).",
    ],
    ACTOR_NOT_ALLOWED: [
      "O workflow não admite este tipo de actor nesta ação; quem pode agir está em actors da política declarada (ação, transição ou decisão).",
    ],
    HUMAN_PRESENCE_REQUIRED: [
      "O humano repete a operação num terminal interativo, fora de agentes, confirmando o que faz, ou pelo board local; o MCP não assina.",
    ],
    ON_BEHALF_OF_REQUIRED: [
      "Repita a operação informando onBehalfOf com a identidade humana local que pediu a ação (pelo CLI ela é preenchida sozinha).",
    ],
    COMMITMENT_TRANSITION_REQUIRED: [
      "Um item só entra na fila ready pela transição ou decisão marcada com commitment: true (no padrão, a aprovação humana da spec).",
    ],
    ACTOR_IDENTITY_MISMATCH: [
      "Repita a operação com a sua própria identidade, sem informar uma identidade humana que não é a sua.",
    ],
    GATE_CHECK_UNCONFIGURED: [
      "Declare um check_type no gate automatizado ou troque-o por um gate humano decidido com letra operation gate-decision.",
    ],
    GATE_EXTERNAL_UNSUPPORTED: [
      "Gates externos não têm validação própria e ficam bloqueados; use um gate humano ou automatizado com check_type.",
    ],
    SIGNED_OPERATION_REQUIRED: [
      "A decisão precisa da assinatura do humano: ele a registra num terminal interativo, fora de agentes, confirmando o que decide, ou pelo board local.",
    ],
    DESTINATION_EXECUTOR_NOT_ELIGIBLE: [
      "Verifique bindings e disponibilidade de executores para o papel e estágio de destino.",
    ],
    NO_COMPATIBLE_EXECUTOR: [
      "Registre ou disponibilize um executor compatível com as capabilities configuradas.",
    ],
    DIRECTION_STALE: [
      "Consulte novamente letra direction e repita a operação com a revisão vigente.",
    ],
    GATE_CHECKS_MISSING: [
      "Execute os comandos do gate com run_gate_checks, a partir da pasta de código do item, e repita a passagem.",
    ],
    GATE_CHECKS_STALE: [
      "Execute os comandos do gate de novo, na pasta e no commit que serão entregues, e repita a passagem.",
    ],
    GATE_CHECKS_FAILED: [
      "Corrija o que o comando apontou, faça o commit e execute os comandos do gate de novo.",
    ],
    GATE_CHECKS_TIMEOUT: [
      "Veja por que o comando não terminou no tempo declarado no fluxo e execute os comandos do gate de novo.",
    ],
    GATE_CHECKS_COMMAND_UNAVAILABLE: [
      "Instale o programa que falta, ou peça a correção do comando no fluxo, e execute os comandos do gate de novo.",
    ],
    GATE_CHECKS_ROOT_INVALID: [
      "Execute a operação a partir da pasta de código do item: uma pasta registrada do workspace ou um worktree do mesmo repositório, com git e ao menos um commit.",
    ],
    GATE_CHECKS_DIRTY: [
      "Faça o commit das mudanças, ou ignore no git os arquivos que os comandos geram, e execute os comandos do gate de novo.",
    ],
    GATE_CHECKS_COMMIT_CHANGED: [
      "Execute os comandos do gate de novo, sem criar commits nem trocar de branch durante a execução.",
    ],
    GATE_CHECKS_DISCARDED: [
      "Consulte a direção vigente: o item mudou durante a execução, e o resultado não foi gravado.",
    ],
    HANDOFF_EXPIRED: [
      "Solicite um novo handoff pelo fluxo canônico; o handoff vencido permanece no histórico.",
    ],
    CLAIM_EXPIRED: [
      "Renove o claim por operação canônica e repita a operação.",
    ],
  };
  return (
    actions[reasonCode] ?? [
      "Consulte a direção vigente e corrija a condição indicada antes de repetir a operação.",
    ]
  );
}

/** The claim's lease, the way validation reads it: a missing heartbeat does not end it. */
function hasUnexpiredLease(item: Item): boolean {
  const expires = item.claimExpiresAt ? Date.parse(item.claimExpiresAt) : Number.NaN;
  return Number.isFinite(expires) && Date.now() < expires;
}

/**
 * ITEM-172: the command that takes a refused commands gate forward, valid in the
 * state of the refusal: run the checks when the caller's claim is live, take the
 * claim first when it is not. The folder is the one the command is run from.
 */
function gateChecksGuidance(
  root: string,
  item: Item,
  gate: Pick<GateResult, "reasonCode">,
  context: OperationContext,
): RefusalGuidance {
  if (!gate.reasonCode?.startsWith("GATE_CHECKS_")) return {};
  const direction = directionForOperation(root, { itemId: item.id });
  if (item.claimedBy && item.claimExecutorId && hasUnexpiredLease(item))
    return {
      nextCommand: `letra operation run-gate-checks ${item.id} --actor ${item.claimedBy} --executor ${item.claimExecutorId} --expected-revision ${direction.revision} --reason ${shellArg(context.reason)}`,
    };
  return claimRequiredGuidance(root, direction, context, {
    itemId: item.id,
    operation: "run_gate_checks",
  });
}

function checkRevision(
  root: string,
  direction: AgentDirectionSnapshot,
  context: OperationContext,
  subject: { itemId?: string; acId?: string; operation: string },
): OperationResult | null {
  if (context.expectedRevision === direction.revision) return null;
  // ITEM-39 AC4/AC5: say which direction was compared and how to get it, so
  // the caller does not have to guess between workspace, item and Run.
  const runId =
    direction.assignment?.status === "assigned" ? direction.assignment.runId : undefined;
  const itemId = subject.itemId ?? direction.item?.id;
  const scope = runId ? `Run ${runId}` : itemId ? `item ${itemId}` : "workspace";
  const command = runId
    ? `letra direction --run ${runId} --json`
    : itemId
      ? `letra direction --item ${itemId} --json`
      : "letra direction --json";
  let sentWorkspaceRevision = false;
  if (itemId) {
    try {
      sentWorkspaceRevision =
        context.expectedRevision === resolveOperationDirection(root, {}).revision;
    } catch {
      sentWorkspaceRevision = false;
    }
  }
  const reason = sentWorkspaceRevision
    ? `A revisão enviada é a da direção de workspace (letra direction sem --item); esta operação compara a direção do ${scope}, revisão vigente ${direction.revision}. Consulte com: ${command}`
    : `A direção do ${scope} mudou desde a última consulta (revisão vigente ${direction.revision}). Consulte com: ${command}`;
  const refused = rejected(root, direction, "DIRECTION_STALE", reason, context, subject);
  return { ...refused, recoveryActions: [`Consulte ${command} e repita a operação com a revisão vigente.`] };
}

function normalizeAcId(value: string): string {
  const match = value
    .trim()
    .match(/^AC(?:[\s-]?gap[\s-]?(\d+(?:\.\d+)*)|[\s-]?(\d+(?:\.\d+)*))$/i);
  return match
    ? match[1]
      ? `AC-gap-${match[1]}`
      : `AC${match[2]}`
    : value.trim().toUpperCase();
}

function resolveDecisionTargetStage(
  stages: Array<{ id: string }>,
  current: string,
  target: string,
): string | null {
  const index = stages.findIndex((stage) => stage.id === current);
  if (index < 0) return null;
  if (target === "next") return stages[index + 1]?.id ?? null;
  if (target === "previous") return stages[index - 1]?.id ?? null;
  if (target === "first") return stages[0]?.id ?? null;
  return stages.some((stage) => stage.id === target) ? target : null;
}

/**
 * ITEM-58 AC3: even reading the direction takes the workspace lock, so a lock
 * held past the short wait can surface anywhere in the claim. It becomes a
 * refusal with the command to repeat; nothing was written, because the claim
 * writes item and Run under one lock taken before any write (AC1).
 */
export async function claimOperation(
  root: string,
  input: ClaimOperationInput,
): Promise<OperationResult> {
  try {
    return await claimOperationLocked(root, input);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "WORKSPACE_TRANSACTION_BUSY") throw error;
    return {
      outcome: "rejected",
      auditId: "audit-unavailable:workspace-busy",
      beforeRevision: input.expectedRevision,
      afterRevision: input.expectedRevision,
      reasonCode: "WORKSPACE_BUSY",
      reason: "O workspace está ocupado por outra operação (por exemplo o board gravando); nada foi alterado. Repita o comando.",
      recoveryActions: ["Repita o mesmo comando em alguns segundos."],
      nextCommand: claimCommand(input.itemId, (input.actor ?? "").trim(), input.capability, input, input.expectedRevision),
      humanRequired: false,
      // The direction could not be read while the lock was held.
      nextDirection: undefined as unknown as AgentDirectionSnapshot,
    };
  }
}

async function claimOperationLocked(
  root: string,
  input: ClaimOperationInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "claim" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Claim exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  const flow = resolveActiveFlow(workspaceRoot, {
    itemId: item.id,
    workflowVersionId: item.workflowVersionId,
  }).flow;
  const stage = flow?.stages.find((candidate) => candidate.id === item.stage);
  if (stage?.zone === "done")
    return rejected(
      workspaceRoot,
      before,
      "ITEM_COMPLETED",
      "Cannot claim a completed item.",
      input,
      subject,
    );
  if (!before.item || before.item.id !== input.itemId)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_CURRENT",
      "O claim exige o item vigente.",
      input,
      subject,
    );

  // The workflow authorizes the role; executor bindings are not an eligibility gate.
  const requestedActor = input.actor.trim();
  const workflowRoles = flow?.roles ?? [];
  const stageRoles =
    stage?.roles ??
    workflowRoles.filter((role) => stage?.agents.includes(role.id));
  const actorForClaim = resolveClaimActor({
    requestedActor,
    handoffTo: item.handoff?.to,
    workflowRoles,
    stageRoles,
    capability: input.capability,
  });
  const handoffExpiresAt = item.handoff?.expiresAt
    ? Date.parse(item.handoff.expiresAt)
    : Number.NaN;
  const activeHandoff = Boolean(
    item.handoff &&
    Number.isFinite(handoffExpiresAt) &&
    handoffExpiresAt > Date.now(),
  );
  // An accepted handoff has already been consumed by its recipient; its expiry
  // must not block that recipient from renewing the claim afterwards.
  // AC2/AC3/AC4: refusals below rebuild the claim with the accepted values.
  // A refusal changes nothing, so `before.revision` is still current.
  const roleCapabilities = (roleId: string): string[] =>
    stageRoles.find((role) => role.id === roleId)?.capabilities ??
    workflowRoles.find((role) => role.id === roleId)?.capabilities ??
    [];
  // ITEM-45: the capability is the caller's when the role has it, else the one
  // of the stage's own work when the role has that; never `capabilities[0]`.
  // Without either, there is no command.
  const retryClaim = (actor: string, capabilities: string[]): RefusalGuidance => {
    const capability = retryCapability(
      { id: actor, capabilities },
      input.capability,
      item.stage,
      flow,
    );
    return capability
      ? {
          nextCommand: claimCommand(item.id, actor, capability, input, before.revision),
        }
      : {};
  };
  // ITEM-56: expiry ends the reservation, not the handoff. Its recipient may
  // still take it (a late acceptance, audited); other stage roles may claim
  // too once the reservation lapsed. Only a handoff waiting on a human stays
  // closed to agents: the lapsed deadline does not hand the decision over.
  const lapsedHandoff =
    item.handoff && item.handoff.status !== "accepted" && !activeHandoff
      ? item.handoff
      : undefined;
  if (
    lapsedHandoff?.to.startsWith("human") &&
    !actorForClaim.startsWith("human")
  )
    return rejected(
      workspaceRoot,
      before,
      "HANDOFF_EXPIRED",
      `O item aguarda decisão de ${lapsedHandoff.to} (handoff de ${lapsedHandoff.from}, prazo vencido em ${lapsedHandoff.expiresAt}); o prazo vencido não transfere a decisão para um agente.`,
      input,
      subject,
      { humanRequired: true },
    );
  const lateRecipient = lapsedHandoff?.to === actorForClaim;
  const activeHandoffForActor =
    (activeHandoff && item.handoff?.to === actorForClaim) || lateRecipient;
  if (activeHandoff && item.handoff && item.handoff.to !== actorForClaim) {
    const recipient = item.handoff.to;
    const recipientCapabilities = roleCapabilities(recipient);
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_NOT_ALLOWED",
      `Handoff ativo direcionado ao papel ${recipient}; o claim deve usar --actor ${recipient}${recipientCapabilities.length ? ` com uma capability do papel (${recipientCapabilities.join(", ")})` : ""}.`,
      input,
      subject,
      recipient.startsWith("human")
        ? { humanRequired: true }
        : retryClaim(recipient, recipientCapabilities),
    );
  }
  const isCurrentHandoffRecipient = activeHandoffForActor;
  const claimIdentityId = isMcpActor(requestedActor)
    ? requestedActor
    : actorForClaim;
  if (isCurrentHandoffRecipient && item.handoff) {
    const acceptedAt = new Date();
    item.handoff.status = "accepted";
    item.handoff.acceptedAt = acceptedAt.toISOString();
    if (lateRecipient) {
      item.handoff.lateAcceptance = true;
      item.handoff.lateByMinutes = Math.max(
        0,
        Math.round((acceptedAt.getTime() - handoffExpiresAt) / 60_000),
      );
    }
  }
  if (
    stage?.agents.length &&
    !stage.agents.includes(actorForClaim) &&
    !isCurrentHandoffRecipient
  ) {
    // Prefer the stage role that already holds the requested capability.
    const suggested =
      stage.agents.find((roleId) =>
        roleCapabilities(roleId).includes(input.capability),
      ) ?? stage.agents[0] ?? actorForClaim;
    const suggestedCapabilities = roleCapabilities(suggested);
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_NOT_ALLOWED",
      `Actor não autorizado no estágio ${stage.id}: ${input.actor}. Papéis aceitos (use o id do papel em --actor): ${stage.agents.join(", ")}.`,
      input,
      subject,
      retryClaim(suggested, suggestedCapabilities),
    );
  }
  const capabilities = roleCapabilities(actorForClaim);
  if (capabilities.length > 0 && !capabilities.includes(input.capability)) {
    const roleVocabulary = new Set(
      [...workflowRoles, ...stageRoles].flatMap((role) => role.capabilities),
    );
    const vocabularyHint = roleVocabulary.has(input.capability)
      ? ""
      : ` "${input.capability}" não é capability de nenhum papel do flow: o claim usa o vocabulário do papel, não o do registro de executores.`;
    return rejected(
      workspaceRoot,
      before,
      "CAPABILITY_INVALID",
      `Capability não permitida para ${actorForClaim}: ${input.capability}. Capabilities do papel: ${capabilities.join(", ")}.${vocabularyHint}`,
      input,
      subject,
      retryClaim(actorForClaim, capabilities),
    );
  }
  const claimHooks = (stage?.hooks?.on_enter ?? []).filter(
    (hook) => hook.auto && hook.requiresClaim,
  );
  for (const hook of claimHooks) {
    if (hook.action === "capture_baseline") continue;
    const operation = flow?.operations[hook.action];
    if (!operation) {
      return rejected(
        workspaceRoot,
        before,
        "HOOK_OPERATION_NOT_CONFIGURED",
        `O hook automático "${hook.action}" não possui operação declarada no flow.`,
        input,
        subject,
      );
    }
    if (
      !operation.allowedInStages.includes("*") &&
      !operation.allowedInStages.includes(item.stage)
    ) {
      return rejected(
        workspaceRoot,
        before,
        "HOOK_STAGE_NOT_ALLOWED",
        `O hook automático "${hook.action}" não é permitido no estágio "${item.stage}".`,
        input,
        subject,
      );
    }
    if (
      operation.requiredCapability &&
      operation.requiredCapability !== input.capability
    ) {
      return rejected(
        workspaceRoot,
        before,
        "CAPABILITY_INVALID",
        `O hook automático "${hook.action}" exige a capability "${operation.requiredCapability}".`,
        input,
        subject,
        // The claim the hook accepts, when the caller's role has that capability.
        roleCapabilities(actorForClaim).includes(operation.requiredCapability)
          ? {
              nextCommand: claimCommand(
                item.id,
                actorForClaim,
                operation.requiredCapability,
                input,
                before.revision,
              ),
            }
          : {},
      );
    }
  }
  const claimExpired = item.claimExpiresAt
    ? Date.now() >= Date.parse(item.claimExpiresAt)
    : false;
  if (
    item.claimedBy &&
    !claimExpired &&
    (item.claimedBy !== actorForClaim ||
      item.claimExecutorId !== input.executorId)
  )
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_CONFLICT",
      `Item já está sob responsabilidade de ${item.claimedBy} (executor ${item.claimExecutorId ?? "desconhecido"}, claim até ${item.claimExpiresAt ?? "?"}).`,
      input,
      subject,
    );
  const ttl = Math.max(1, Math.min(1440, input.ttlMinutes ?? 30));
  const now = new Date();
  item.claimedBy = actorForClaim;
  item.claimedAt = now.toISOString();
  item.claimExecutorId = input.executorId.trim();
  item.claimCapability = input.capability.trim();
  item.claimRevision = before.revision;
  item.claimTtlMinutes = ttl;
  item.claimExpiresAt = new Date(now.getTime() + ttl * 60_000).toISOString();
  if (!item.workflowVersionId && flow?.workflowVersionId) {
    item.workflowVersionId = flow.workflowVersionId;
    item.workflowVersionNumber = flow.workflowVersionNumber ?? undefined;
  }
  // Claiming a stage that captures the pre-Code baseline captures it when it is
  // missing or incomplete: no change has been made under this claim yet, and a
  // partial baseline can never validate a Security review.
  const capturesBaseline = (stage?.hooks?.on_enter ?? []).some(
    (hook) => hook.auto && hook.action === "capture_baseline",
  );
  // The baseline is captured before the lock (it reads the source tree) and staged
  // on the workflow the transaction writes.
  const baseline =
    capturesBaseline && !isUsableBaseline(item.securityBaselineRef)
      ? captureSecurityBaseline(securityExecutionRoot(workspaceRoot, workflow))
      : null;
  // ITEM-58 AC1, ITEM-141 AC3: the item claim and its Run are ONE store change.
  // The store takes its write lock before it reads (BEGIN IMMEDIATE in SQLite), so two
  // sessions claiming the same item are serialized and the second one reads the first
  // one's claim; the direction is compared again inside, under the lock. A busy store
  // refuses cleanly, and nothing of the claim survives without its Run: in SQLite the
  // whole change rolls back, and a store that cannot (files) restores the item.
  let pristine: Workflow | null = null;
  let after: AgentDirectionSnapshot = before;
  let claimedRun: RunEntity | undefined;
  let lockedOutcome: OperationResult | null;
  try {
    lockedOutcome = operationalStore(workspaceRoot).apply<OperationResult | null>({
      decide: (): { result: OperationResult | null } => {
    // Same direction the operations compare (ITEM-39), now read under the write lock.
    const lockedDirection = resolveOperationDirection(workspaceRoot, { itemId: item.id });
    if (lockedDirection.revision !== before.revision)
      return {
        result: rejected(
          workspaceRoot,
          before,
          "CLAIM_WRITE_FAILED",
          `DIRECTION_STALE: expected ${before.revision}, current ${lockedDirection.revision}`,
          input,
          subject,
        ),
      };
    // ITEM-141 AC8: the claim is built on the workflow as it is now, under the lock,
    // and changes only the claimed item. The workflow read before the lock may miss
    // a change another session committed to a different item since then; the
    // direction compared above is scoped to this item and would not notice it.
    pristine = loadWorkflow(workspaceRoot);
    const current = loadWorkflow(workspaceRoot);
    const currentItem = current?.items.find((candidate) => candidate.id === item.id);
    if (!current || !currentItem)
      return {
        result: rejected(
          workspaceRoot,
          before,
          "CLAIM_WRITE_FAILED",
          `Item ${item.id} não encontrado no estado atual do workspace.`,
          input,
          subject,
        ),
      };
    copyClaimFields(item, currentItem);
    if (baseline) stageItemBaseline(current, currentItem, baseline);
    current.updatedAt = now.toISOString();
    try {
      saveWorkflow(workspaceRoot, current);
    } catch (error) {
      return {
        result: rejected(
          workspaceRoot,
          before,
          "CLAIM_WRITE_FAILED",
          error instanceof Error ? error.message : "Falha ao persistir claim.",
          input,
          subject,
        ),
      };
    }
    after = directionForOperation(workspaceRoot, input);
    if (item.workflowVersionId) {
      const nowIso = now.toISOString();
      const runStore = readExecutionRuns(workspaceRoot);
      const priorRun = runStore.runs.find(
        (run) =>
          run.itemId === item.id &&
          (run.status === "running" ||
            run.status === "queued" ||
            run.status === "waiting-human"),
      );
      const lease = {
        expiresAt: item.claimExpiresAt!,
        heartbeatAt: nowIso,
        ttlMinutes: ttl,
      };
      try {
        let runId: string;
        if (priorRun) {
          const resumed = updateExecutionRun(
            workspaceRoot,
            priorRun.id,
            priorRun.revision,
            (run) => ({
              ...run,
              binding: {
                actorId: actorForClaim,
                identityId: claimIdentityId,
                roleId: actorForClaim,
                executorId: input.executorId.trim(),
              },
              authorization: {
                kind: isCurrentHandoffRecipient ? "handoff" : "claim",
                actorId: actorForClaim,
                referenceId: isCurrentHandoffRecipient
                  ? `handoff:${item.id}:${item.handoff?.timestamp ?? nowIso}`
                  : `claim:${item.id}:${nowIso}`,
                grantedAt: nowIso,
                revision: before.revision,
              },
              workflowStageId: item.stage,
              cycle:
                run.cycle.endedAt !== null
                  ? {
                      number: run.cycle.number + 1,
                      startedAt: nowIso,
                      endedAt: null,
                    }
                  : run.cycle,
              lease,
              revision: run.revision + 1,
              directionRevision: after.revision,
              updatedAt: nowIso,
              status: "running",
              result: null,
            }),
          );
          runId = resumed.id;
        } else {
          runId = `run-${randomUUID()}`;
          const run: RunEntity = {
            id: runId,
            workspaceId: resolveWorkspaceRoot(workspaceRoot).workspaceRoot,
            itemId: item.id,
            binding: {
              actorId: actorForClaim,
              identityId: claimIdentityId,
              roleId: actorForClaim,
              executorId: input.executorId.trim(),
            },
            authorization: {
              kind: isCurrentHandoffRecipient ? "handoff" : "claim",
              actorId: actorForClaim,
              referenceId: isCurrentHandoffRecipient
                ? `handoff:${item.id}:${item.handoff?.timestamp ?? nowIso}`
                : `claim:${item.id}:${nowIso}`,
              grantedAt: nowIso,
              revision: before.revision,
            },
            workflowVersionId: item.workflowVersionId,
            workflowStageId: item.stage,
            cycle: { number: 1, startedAt: nowIso, endedAt: null },
            lease,
            revision: 1,
            directionRevision: after.revision,
            createdAt: nowIso,
            updatedAt: nowIso,
            result: null,
            handoffs: [],
            gateDecisions: [],
            evidence: [],
            status: "running",
          };
          createExecutionRun(workspaceRoot, run);
        }
        claimedRun = readExecutionRuns(workspaceRoot).runs.find(
          (run) => run.id === runId,
        );
        after = resolveDirection(workspaceRoot, {
          runId,
          executorId: input.executorId,
        });
      } catch (error) {
        // ITEM-58 AC1: the item claim must not survive without its Run.
        let undone = false;
        if (pristine) {
          try {
            saveWorkflow(workspaceRoot, pristine);
            undone = true;
          } catch {
            undone = false;
          }
        }
        const cause = error instanceof Error ? error.message : "Falha ao persistir a Run do claim.";
        return {
          result: rejected(
            workspaceRoot,
            before,
            "RUN_CLAIM_WRITE_FAILED",
            undone
              ? `${cause} O claim do item foi desfeito; repita o comando.`
              : `${cause} Não foi possível desfazer o claim do item.`,
            input,
            subject,
            { nextCommand: claimCommand(item.id, actorForClaim, input.capability, input, before.revision) },
          ),
        };
      }
    }
      return { result: null };
      },
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("WORKSPACE_TRANSACTION_BUSY")) throw error;
    return rejected(
      workspaceRoot,
      before,
      "WORKSPACE_BUSY",
      "O workspace está ocupado por outra operação (por exemplo o board gravando); nada foi alterado. Repita o comando.",
      input,
      subject,
      { nextCommand: claimCommand(item.id, actorForClaim, input.capability, input, before.revision) },
    );
  }
  if (lockedOutcome) return lockedOutcome;
  // The scan that followed every claim write (health record, auto-fix) runs once it has committed.
  await runWorkflowDiagnostics(workspaceRoot, undefined, true);
  const entry = audit(workspaceRoot, "agent_claim_requested", before, {
    outcome: "accepted",
    reasonCode: "CLAIM_ACCEPTED",
    reason: input.reason,
    actor: actorForClaim,
    itemId: item.id,
    details: {
      executorId: input.executorId,
      capability: input.capability,
      ttlMinutes: ttl,
      expiresAt: item.claimExpiresAt,
      originalActor: input.actor,
      runId: claimedRun?.id,
      runRevision: claimedRun?.revision,
      cycle: claimedRun?.cycle.number,
      ...(lateRecipient
        ? {
            lateAcceptance: true,
            lateByMinutes: item.handoff?.lateByMinutes,
            handoffExpiresAt: item.handoff?.expiresAt,
          }
        : {}),
    },
  });
  for (const hook of claimHooks) {
    if (hook.action === "capture_baseline") continue;
    if (hook.action === "security_review") {
      const hookInput: SecurityReviewInput = {
        itemId: item.id,
        executorId: input.executorId,
        actor: actorForClaim,
        expectedRevision: "",
        reason: `Hook automático on_enter: ${hook.action}`,
        idempotencyKey: input.idempotencyKey
          ? `${input.idempotencyKey}:${hook.action}`
          : undefined,
      };
      // The hook checks its revision with directionForOperation, which is not the
      // view `after` was built from; give it the revision of its own view.
      hookInput.expectedRevision = directionForOperation(workspaceRoot, hookInput).revision;
      const hookResult = await runSecurityReviewOperation(workspaceRoot, hookInput);
      after = hookResult.nextDirection;
      if (hookResult.outcome !== "accepted") {
        return rememberIdempotentWithoutReport(
          workspaceRoot,
          input,
          result(
            before,
            entry.id,
            hookResult.outcome,
            hookResult.reasonCode,
            hookResult.reason,
            after,
            {
              securityReview: hookResult.securityReview,
              securitySummary: hookResult.securitySummary,
            },
          ),
        );
      }
      continue;
    }
    return rememberIdempotent(
      workspaceRoot,
      input,
      result(
        before,
        entry.id,
        "rejected",
        "HOOK_ACTION_UNSUPPORTED",
        `O hook automático "${hook.action}" não possui executor registrado.`,
        after,
      ),
    );
  }
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "CLAIM_ACCEPTED", input.reason, after),
  );
}

// ---------------------------------------------------------------------------
// ITEM-71 (spec proximo-trabalho): next_work
// ---------------------------------------------------------------------------

export interface NextWorkInput {
  /** The role asking for work; `roles` lets one actor hold several. */
  role: string;
  roles?: string[];
  executorId: string;
  capability?: string;
  ttlMinutes?: number;
  reason?: string;
  idempotencyKey?: string;
}

export type NextWorkResult = OperationResult;

/** Reading the direction takes the workspace lock; a short wait is not a failure of `next_work`. */
async function retryBusy<T>(work: () => T | Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= 12 || !(error instanceof Error) || error.message !== "WORKSPACE_TRANSACTION_BUSY") throw error;
      await new Promise((done) => setTimeout(done, 25 + attempt * 25));
    }
  }
}

async function pullItemInto(
  root: string,
  itemId: string,
  stageId: string,
): Promise<boolean> {
  const workflow = loadWorkflow(root);
  const item = workflow?.items.find((candidate) => candidate.id === itemId);
  if (!workflow || !item) return false;
  const now = new Date().toISOString();
  item.stage = stageId;
  item.stageEnteredAt = now;
  workflow.updatedAt = now;
  const written = await retryBusy(async () =>
    writeWorkflow(root, {
      workflow,
      source: "flow-move",
      itemId,
      skipSitrep: true,
      skipLog: true,
      skipAdapters: true,
      quiet: true,
      confineAdapterWrites: true,
      expectedRevision: directionForOperation(root, { itemId }).revision,
    }),
  );
  return written.ok;
}

/**
 * Hands the next item of the role to the caller: select, pull from `ready` when the
 * stage declares it, and claim, as one request. Exclusivity is the claim's (ITEM-58):
 * two callers that pick the same item cannot both get it, and the one that loses
 * takes the next. A pulled item whose claim then fails goes back to `ready`, so it
 * never stays in the stage without an owner because of this operation.
 */
export async function nextWorkOperation(
  root: string,
  input: NextWorkInput,
): Promise<NextWorkResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const roles = [...new Set([input.role, ...(input.roles ?? [])].map((role) => role.trim()).filter(Boolean))];
  const reason = input.reason?.trim() || "next_work";
  const before = await retryBusy(() => directionForOperation(workspaceRoot, {}));
  const context: OperationContext = { expectedRevision: before.revision, reason, actor: roles[0] };
  const subject = { operation: "next_work" };
  const refuse = (
    code: string,
    message: string,
    guidance: RefusalGuidance = {},
    extra: Pick<NextWorkResult, "blocked"> = {},
  ): NextWorkResult => ({
    ...rejected(workspaceRoot, before, code, message, context, subject, guidance),
    ...extra,
  });

  if (roles.length === 0)
    return refuse("ROLE_REQUIRED", "next_work exige o papel de quem pede trabalho (--role).");
  const flow = resolveActiveFlow(workspaceRoot).flow;
  if (!flow || !loadWorkflow(workspaceRoot))
    return refuse("WORKFLOW_NOT_CONFIGURED", "Não há workflow publicado neste workspace.");

  // AC9: a role that no flow stage staffs has nothing to ask for; say which roles do.
  if (roleFlowStages(flow, roles).length === 0) {
    const staffed = [
      ...new Set(
        flow.stages
          .filter((stage) => normalizeStageZone(stage.zone) === "flow")
          .flatMap((stage) => stage.roleIds),
      ),
    ];
    return refuse(
      "ROLE_NOT_ALLOWED",
      `Nenhum estágio do fluxo é atendido por ${roles.join(", ")}. Papéis que atendem estágios: ${staffed.join(", ") || "nenhum"}.`,
      staffed[0]
        ? { nextCommand: `letra work next --role ${staffed[0]} --executor ${input.executorId}` }
        : {},
    );
  }

  const tried = new Set<string>();
  let lastRefusal: OperationResult | undefined;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const workflow = await retryBusy(() => loadWorkflow(workspaceRoot));
    if (!workflow) break;
    const selection = selectWork({ workflow, flow, roles });
    const candidate = selection.eligible.find((entry) => !tried.has(entry.item.id));
    if (!candidate) {
      if (lastRefusal) return { ...lastRefusal } as NextWorkResult;
      const blocked = { queued: selection.queued, ...selection.blocked };
      const full = selection.blocked.wip[0];
      if (full)
        return refuse(
          "WIP_LIMIT_REACHED",
          `O estágio ${full.stageId} está no limite de WIP (${full.limit}), ocupado por ${full.occupants.join(", ")}; aguardam: ${full.waiting.join(", ")}.`,
          {},
          { blocked },
        );
      const motives = [
        selection.queued === 0 ? "a fila está vazia" : "",
        blocked.claimed.length ? `com claim vigente: ${blocked.claimed.join(", ")}` : "",
        blocked.dependencies.length ? `com dependências pendentes: ${blocked.dependencies.join(", ")}` : "",
        blocked.handoff.length ? `reservados por handoff a outro papel: ${blocked.handoff.join(", ")}` : "",
      ].filter(Boolean);
      return refuse(
        "NO_ELIGIBLE_WORK",
        `Nenhum item elegível para ${roles.join(", ")}: ${motives.join("; ")}.`,
        {},
        { blocked },
      );
    }
    tried.add(candidate.item.id);
    const { item, target, from, pulled } = candidate;
    const capability = input.capability ?? stageWorkCapability(target.id, flow);
    const claimRole = roles.find((role) => target.roleIds.includes(role)) ?? roles[0]!;
    if (!capability) {
      lastRefusal = refuse(
        "CAPABILITY_UNKNOWN",
        `O estágio ${target.id} não declara a capability do seu trabalho; passe --capability.`,
      );
      continue;
    }
    if (pulled && !(await pullItemInto(workspaceRoot, item.id, target.id))) {
      lastRefusal = refuse(
        "PULL_FAILED",
        `Não foi possível mover ${item.id} de ${from.id} para ${target.id}; nada foi alterado.`,
      );
      continue;
    }
    let claimed: OperationResult | undefined;
    for (let busy = 0; busy < 5; busy += 1) {
      claimed = await claimOperation(workspaceRoot, {
        itemId: item.id,
        executorId: input.executorId,
        capability,
        actor: claimRole,
        ttlMinutes: input.ttlMinutes,
        reason,
        expectedRevision: (await retryBusy(() => directionForOperation(workspaceRoot, { itemId: item.id }))).revision,
        ...(input.idempotencyKey ? { idempotencyKey: `${input.idempotencyKey}:${item.id}` } : {}),
      });
      // Busy, or another claim committed between reading the revision and the claim (ITEM-141):
      // read the revision again; the retry then sees that claim and refuses with CLAIM_CONFLICT.
      if (claimed.reasonCode !== "WORKSPACE_BUSY" && claimed.reasonCode !== "DIRECTION_STALE") break;
      await new Promise((done) => setTimeout(done, 40 + busy * 30));
    }
    if (claimed?.outcome === "accepted") {
      return {
        ...claimed,
        work: {
          itemId: item.id,
          stage: target.id,
          ...(pulled ? { pulledFrom: from.id } : {}),
          order: target.pull?.order ?? "rank",
        },
      };
    }
    lastRefusal = claimed;
    if (pulled) {
      // Taken by someone else in the meantime: the item is theirs. Otherwise it goes back.
      const current = loadWorkflow(workspaceRoot)?.items.find((entry) => entry.id === item.id);
      if (current && !itemHasLiveClaim(current, Date.now())) await pullItemInto(workspaceRoot, item.id, from.id);
    }
  }
  return lastRefusal
    ? ({ ...lastRefusal } as NextWorkResult)
    : refuse("NO_ELIGIBLE_WORK", "Nenhum item pôde ser reivindicado agora.");
}
export async function recordExecutionEvent(
  root: string,
  input: ExecutionEventInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: input.status };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  let usage: ExecutionUsage | undefined;
  if (input.usage !== undefined) {
    const checked = validateExecutionUsage(input.usage);
    if ("error" in checked)
      return rejected(
        workspaceRoot,
        before,
        "USAGE_INVALID",
        checked.error,
        input,
        subject,
      );
    usage = checked.usage;
  }
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Evento exige identidade do actor.",
      input,
      subject,
    );
  if (!before.item || before.item.id !== input.itemId)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_CURRENT",
      "Evento exige o item vigente.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  const resolvedEventActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  const expired =
    !item.claimExpiresAt || Date.now() >= Date.parse(item.claimExpiresAt);
  if (
    item.claimedBy !== resolvedEventActor ||
    item.claimExecutorId !== input.executorId
  )
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_REQUIRED",
      "Actor e executor precisam possuir o claim vigente.",
      input,
      subject,
    );
  if (expired)
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_EXPIRED",
      "O lease do claim expirou; faça um novo claim.",
      input,
      subject,
    );
  const nowDate = new Date();
  const now = nowDate.toISOString();
  item.activityStatus = input.status;
  if (input.status === "started") item.activityStartedAt = now;
  if (input.status === "heartbeat" || input.status === "started")
    item.lastHeartbeatAt = now;
  if (input.status === "heartbeat")
    item.claimExpiresAt = new Date(
      nowDate.getTime() + (item.claimTtlMinutes ?? 30) * 60_000,
    ).toISOString();
  if (input.status === "started" || input.status === "succeeded")
    item.lastFailure = undefined;
  if (input.status === "succeeded" && item.handoff)
    item.handoff.status = "completed";
  if (input.status === "failed")
    item.lastFailure = {
      code: input.errorCode ?? "EXECUTION_FAILED",
      message: input.message ?? "Execução falhou.",
      recovery: input.recovery ?? "human",
      at: now,
    };
  workflow.updatedAt = now;
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-claim",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision: before.revision,
  });
  if (!writeResult.ok)
    return rejected(
      workspaceRoot,
      before,
      "EVENT_WRITE_FAILED",
      writeResult.error ?? "Falha ao persistir evento.",
      input,
      subject,
    );
  let after = directionForOperation(workspaceRoot, input);
  const run = readExecutionRuns(workspaceRoot).runs.find(
    (entry) =>
      entry.itemId === item.id &&
      entry.binding.executorId === input.executorId &&
      entry.status === "running",
  );
  if (run) {
    const terminal = input.status === "succeeded" || input.status === "failed";
    // ITEM-87: a success on an item with no stage left is the end of its Run,
    // not a `running` Run without a lease.
    const itemFinished =
      input.status === "succeeded" &&
      isFinalStage(
        resolveActiveFlow(workspaceRoot, {
          itemId: item.id,
          workflowVersionId: item.workflowVersionId,
        }).flow,
        item.stage,
      );
    try {
      const updated = updateExecutionRun(
        workspaceRoot,
        run.id,
        run.revision,
        (current) => ({
          ...current,
          lease: terminal
            ? null
            : {
                expiresAt:
                  item.claimExpiresAt ?? current.lease?.expiresAt ?? now,
                heartbeatAt: now,
                ttlMinutes:
                  item.claimTtlMinutes ?? current.lease?.ttlMinutes ?? 30,
              },
          cycle: terminal ? { ...current.cycle, endedAt: now } : current.cycle,
          revision: current.revision + 1,
          directionRevision: after.revision,
          updatedAt: now,
          status:
            input.status === "failed"
              ? "failed"
              : itemFinished
                ? "completed"
                : "running",
          result:
            input.status === "succeeded" || input.status === "failed"
              ? {
                  outcome:
                    input.status === "succeeded" ? "succeeded" : "failed",
                  finishedAt: now,
                  summary: input.message,
                  evidenceIds: current.evidence.map((evidence) => evidence.id),
                  ...(usage ? { usage } : {}),
                }
              : current.result,
        }),
      );
      after = resolveOperationDirection(workspaceRoot, { runId: updated.id });
    } catch (error) {
      return rejected(
        workspaceRoot,
        before,
        "RUN_EVENT_WRITE_FAILED",
        error instanceof Error
          ? error.message
          : "Falha ao persistir evento na Run.",
        input,
        subject,
      );
    }
  }
  const currentRun = run
    ? readExecutionRuns(workspaceRoot).runs.find((entry) => entry.id === run.id)
    : undefined;
  const entry = audit(workspaceRoot, "agent_execution_event", before, {
    outcome: "accepted",
    reasonCode: "EVENT_RECORDED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      status: input.status,
      executorId: input.executorId,
      message: input.message,
      recovery: input.recovery,
      errorCode: input.errorCode,
      runId: currentRun?.id,
      runRevision: currentRun?.revision,
      cycle: currentRun?.cycle.number,
      ...(usage ? { usage } : {}),
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "EVENT_RECORDED", input.reason, after),
  );
}

function markPendingAc(content: string, acId: string): string | null {
  const lines = content.split("\n");
  const expected = normalizeAcId(acId);
  const index = lines.findIndex((line) => {
    if (!/^\s*-\s*\[ \]\s*\*\*/.test(line)) return false;
    const label = line.match(/\*\*([^*]+)\*\*/)?.[1] ?? "";
    const id = label.match(
      /\bAC(?:[\s-]?gap[\s-]?(\d+(?:\.\d+)*)|[\s-]?(\d+(?:\.\d+)*))\b/i,
    );
    return id ? normalizeAcId(id[0]) === expected : false;
  });
  if (index < 0) return null;
  lines[index] = lines[index].replace(/\[ \]/, "[x]");
  return lines.join("\n");
}

export async function runValidationOperation(
  root: string,
  context: RunValidationInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, context);
  if (replay) return replay;
  const before = validationDirectionForOperation(workspaceRoot, context);
  const stale = checkRevision(workspaceRoot, before, context, {
    operation: "validate",
  });
  if (stale) return stale;
  // ITEM-103: a validation is recorded on the item, so only the claim holder
  // (or the local human) may record it. An agent without the claim could
  // otherwise satisfy the "automated" gate for work that is not its own.
  const validatingItem =
    before.item &&
    loadWorkflow(workspaceRoot)?.items.find(
      (candidate) => candidate.id === before.item?.id,
    );
  const validatedBy = validatingItem
    ? resolveOperationActor(
        workspaceRoot,
        (context.actor ?? "").trim(),
        validatingItem,
        context.executorId,
      )
    : (context.actor ?? "").trim();
  if (validatingItem && !isVerifiedLocalHuman(workspaceRoot, validatedBy)) {
    const expired =
      !validatingItem.claimExpiresAt ||
      !Number.isFinite(Date.parse(validatingItem.claimExpiresAt)) ||
      Date.now() >= Date.parse(validatingItem.claimExpiresAt);
    const ownsClaim =
      Boolean(validatingItem.claimedBy) &&
      validatingItem.claimedBy === validatedBy &&
      validatingItem.claimExecutorId === context.executorId;
    if (!ownsClaim || expired)
      return rejected(
        workspaceRoot,
        before,
        ownsClaim && expired ? "CLAIM_EXPIRED" : "CLAIM_REQUIRED",
        "A validação exige o claim vigente do item, com actor, executor e lease válido.",
        context,
        { itemId: validatingItem.id, operation: "validate" },
      );
  }
  const persistenceRevision = directionForOperation(
    workspaceRoot,
    context,
  ).revision;

  const validation = await validate(workspaceRoot, {
    format: "silent",
    exit: false,
    log: false,
  });
  const workflow = loadWorkflow(workspaceRoot);
  const item =
    before.item &&
    workflow?.items.find((candidate) => candidate.id === before.item?.id);
  if (workflow && item) {
    const now = new Date();
    item.validation = {
      schemaVersion: "1",
      outcome: validation.failed === 0 ? "accepted" : "rejected",
      validatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
      validatedBy,
      ...(context.executorId ? { executorId: context.executorId } : {}),
      summary: {
        passed: validation.passed,
        failed: validation.failed,
        warnings: validation.warnings,
      },
    };
    workflow.updatedAt = now.toISOString();
    const write = await writeWorkflow(workspaceRoot, {
      workflow,
      source: "flow-validate",
      itemId: item.id,
      skipAdapters: true,
      skipSitrep: true,
      skipLog: true,
      skipEngine: true,
      quiet: true,
      confineAdapterWrites: true,
      expectedRevision: persistenceRevision,
    });
    if (!write.ok) {
      return rejected(
        workspaceRoot,
        before,
        "VALIDATION_EVIDENCE_WRITE_FAILED",
        write.error ?? "Falha ao persistir a evidência canônica de validação.",
        context,
        { itemId: item.id, operation: "validate" },
      );
    }
    // Validation updates only runtime evidence in workflow.json. Refresh the
    // generated catalog afterward so its mtime does not make the next
    // validation falsely report CATALOG_STALE for this non-catalog change.
    try {
      const { writeSpecCatalog } = await import("../spec-catalog/service.js");
      writeSpecCatalog(workspaceRoot, workflow);
    } catch {
      return rejected(
        workspaceRoot,
        before,
        "CATALOG_REFRESH_FAILED",
        "A validação foi registrada, mas não foi possível atualizar o catálogo derivado.",
        context,
        { itemId: item.id, operation: "validate" },
      );
    }
  }
  const after = validationDirectionForOperation(workspaceRoot, context);
  const entry = audit(workspaceRoot, "agent_validation_run", before, {
    outcome: validation.failed === 0 ? "accepted" : "rejected",
    reasonCode:
      validation.failed === 0 ? "VALIDATION_COMPLETED" : "VALIDATION_FAILED",
    reason: context.reason,
    actor: context.actor,
    itemId: before.item?.id,
    details: { validation, evidence: item?.validation },
  });
  return rememberIdempotent(
    workspaceRoot,
    context,
    result(
      before,
      entry.id,
      validation.failed === 0 ? "accepted" : "rejected",
      validation.failed === 0 ? "VALIDATION_COMPLETED" : "VALIDATION_FAILED",
      context.reason,
      after,
      { validation },
    ),
  );
}

/**
 * ITEM-172: runs the commands the item's published version declares for the exit
 * gate of its stage, in the caller's checkout, and records the result on the item.
 *
 * The commands run outside every lock. The record is one write at the end, on the
 * item read again under the store's lock, so a run that dies leaves the previous
 * state; the gate itself (`GateChecker`) only reads the record. There is no
 * idempotent replay: asking again always runs again, on the checkout as it is.
 */
export async function runGateChecksOperation(
  root: string,
  input: RunGateChecksInput,
  onProgress: (line: string) => void = () => {},
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const before = directionForOperation(workspaceRoot, { itemId: input.itemId });
  const subject = { itemId: input.itemId, operation: "run_gate_checks" };
  const refuse = (reasonCode: string, reason: string, guidance?: RefusalGuidance) =>
    rejected(workspaceRoot, before, reasonCode, reason, input, subject, guidance);
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  const item = loadWorkflow(workspaceRoot)?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!item) return refuse("ITEM_NOT_FOUND", "Item não encontrado.");
  const actor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  const ownsClaim =
    Boolean(item.claimedBy) &&
    item.claimedBy === actor &&
    item.claimExecutorId === input.executorId;
  if (!ownsClaim || !hasUnexpiredLease(item))
    return refuse(
      ownsClaim ? "CLAIM_EXPIRED" : "CLAIM_REQUIRED",
      "Executar os comandos do gate exige o claim vigente do item, com actor e executor.",
    );

  const declared = new GateChecker(workspaceRoot).commandsGate(item);
  const commands = declared?.gate.commands ?? [];
  const workflowVersionId = declared?.workflowVersionId;
  if (!declared || !workflowVersionId || commands.length === 0)
    return refuse(
      "GATE_CHECK_UNCONFIGURED",
      `O gate de saída do estágio "${item.stage}" não declara comandos válidos na versão do fluxo deste item.`,
    );
  const gateId = declared.gate.id;

  // LESSONS L04: every check comes before the first command and the first write.
  const dataDir = getLetraDir(workspaceRoot);
  const start = belongsToWorkspace(input.codeRoot, dataDir)
    ? readCheckout(input.codeRoot)
    : null;
  if (!start)
    return refuse(
      "GATE_CHECKS_ROOT_INVALID",
      "A pasta informada não é uma pasta deste workspace nem um worktree dela, ou não usa git com ao menos um commit.",
    );
  const dirtyGuidance = (hidden: string[]) => ({
    nextCommand: hidden.length > 0 ? "git ls-files -v" : "git status --short",
  });
  // The usual `git status` does not show these, so the refusal has to name them.
  const hiddenNote = (hidden: string[]) =>
    hidden.length === 0
      ? ""
      : ` O git está marcado para não mostrar a mudança em: ${hidden.slice(0, 3).join(", ")}${hidden.length > 3 ? ` e mais ${hidden.length - 3}` : ""}. Desfaça a marca com "git update-index --no-assume-unchanged <arquivo>" ou "git update-index --no-skip-worktree <arquivo>" e faça o commit ou desfaça a mudança.`;
  if (start.dirty)
    return refuse(
      "GATE_CHECKS_DIRTY",
      `A pasta de código tem mudanças sem commit; os comandos testariam algo diferente do que será entregue.${hiddenNote(start.hidden)}`,
      dirtyGuidance(start.hidden),
    );

  const startedAt = new Date().toISOString();
  const results: GateCheckCommandResult[] = [];
  for (const [index, command] of commands.entries()) {
    const label = `[${index + 1}/${commands.length}] ${command.id}`;
    onProgress(`${label}: em execução (limite de ${command.timeoutSeconds} s)`);
    const outcome = await runGateCommand(command, start.root);
    results.push({
      id: command.id,
      exitCode: outcome.exitCode,
      ...(outcome.failure ? { failure: outcome.failure } : {}),
      durationMs: outcome.durationMs,
      outputTail: outputTail(outcome.output, start.root, process.env, outcome.truncated),
    });
    onProgress(
      `${label}: ${outcome.exitCode === null ? (outcome.failure ?? "interrompido") : `código ${outcome.exitCode}`} em ${(outcome.durationMs / 1000).toFixed(1)} s`,
    );
    if (outcome.exitCode !== 0) break;
  }
  const record: GateCheckRecord = {
    schemaVersion: "1",
    gateId,
    workflowVersionId,
    commit: start.commit,
    branch: start.branch,
    root: start.root,
    executorId: input.executorId,
    startedAt,
    finishedAt: new Date().toISOString(),
    outcome: results.every((entry) => entry.exitCode === 0) ? "passed" : "failed",
    commands: results,
  };
  const failure = failedCommandVerdict(record);
  const also = failure ? ` Além disso: ${failure.reason}` : "";

  const end = readCheckout(start.root);
  if (!end || end.commit !== start.commit || end.branch !== start.branch)
    return refuse(
      "GATE_CHECKS_COMMIT_CHANGED",
      `O commit ou o branch da pasta mudou durante a execução; o resultado foi descartado.${also}`,
      gateChecksGuidance(workspaceRoot, item, { reasonCode: "GATE_CHECKS_COMMIT_CHANGED" }, input),
    );
  if (end.dirty)
    return refuse(
      "GATE_CHECKS_DIRTY",
      `A pasta de código ficou com mudanças sem commit durante a execução; o resultado foi descartado.${hiddenNote(end.hidden)}${also}`,
      dirtyGuidance(end.hidden),
    );

  let recorded = false;
  await retryBusy(() =>
    operationalStore(workspaceRoot).apply({
      decide: (current) => {
        const now = current.workflow?.items.find(
          (candidate) => candidate.id === item.id,
        );
        recorded =
          now !== undefined &&
          now.stage === item.stage &&
          now.workflowVersionId === item.workflowVersionId &&
          now.claimedBy === item.claimedBy &&
          now.claimedAt === item.claimedAt &&
          now.claimExecutorId === item.claimExecutorId;
        if (!recorded || !current.workflow) return { result: undefined };
        // LESSONS L06: the item as it is now, with only this gate's record replaced.
        return {
          result: undefined,
          workflow: {
            ...current.workflow,
            updatedAt: record.finishedAt,
            items: current.workflow.items.map((candidate) =>
              candidate.id === item.id
                ? { ...candidate, gateChecks: { ...candidate.gateChecks, [gateId]: record } }
                : candidate,
            ),
          },
        };
      },
    }),
  );
  if (!recorded)
    return refuse(
      "GATE_CHECKS_DISCARDED",
      `O item mudou de estágio, de versão do fluxo ou de claim durante a execução; o resultado foi descartado.${also}`,
    );

  const after = directionForOperation(workspaceRoot, { itemId: input.itemId });
  const shown: GateCheckRecord = { ...record, root: displayPath(record.root) };
  if (failure) {
    const refusal = rejected(
      workspaceRoot,
      after,
      failure.reasonCode ?? "GATE_CHECKS_FAILED",
      failure.reason ?? "Um comando do gate falhou.",
      input,
      subject,
      gateChecksGuidance(workspaceRoot, item, failure, input),
    );
    return { ...refusal, beforeRevision: before.revision, gateChecks: shown };
  }
  const entry = audit(workspaceRoot, "agent_execution_event", before, {
    outcome: "accepted",
    reasonCode: "GATE_CHECKS_PASSED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: { executorId: input.executorId, gateId, commit: record.commit, branch: record.branch },
  });
  return {
    ...result(before, entry.id, "accepted", "GATE_CHECKS_PASSED", input.reason, after),
    gateChecks: shown,
  };
}

function securityPolicyFor(root: string): {
  blockOnCritical: boolean;
  blockOnHigh: boolean;
} {
  const harness = loadHarness(
    resolveHarnessRoot(root, DEFAULT_HARNESS_VERSION),
  );
  const workflow = loadWorkflow(root);
  const policyId = workflow?.template
    ? harness?.flows[workflow.template]?.defaultPolicy
        ?.replace(/^.*[\\/]/, "")
        .replace(/\.json$/, "")
    : "sdlc-default";
  const policy = policyId ? harness?.policies[policyId]?.security : undefined;
  return {
    blockOnCritical: policy?.blockOnCritical ?? true,
    blockOnHigh: policy?.blockOnHigh ?? true,
  };
}

function securityExecutionRoot(root: string, workflow: Workflow): string {
  const execution = resolveExecutionWorkspace({
    workflow,
    workspaceRoot: root,
  });
  return execution.ok ? execution.root : resolveSecurityExecutionRoot(root);
}

/**
 * Runs the automatic, claim-free on_enter hooks of a stage the item has just
 * entered. Passage runs them inline; gate decisions and rework also move items
 * between stages and must not skip them (e.g. the pre-Code security baseline).
 */
function runClaimFreeEnterHooks(
  root: string,
  workflow: Workflow,
  item: Workflow["items"][number],
  stage: { hooks?: { on_enter?: Array<{ action: string; auto?: boolean; requiresClaim?: boolean }> } } | undefined,
): void {
  for (const hook of stage?.hooks?.on_enter ?? []) {
    if (!hook.auto || hook.requiresClaim) continue;
    if (hook.action === "capture_baseline" && !isUsableBaseline(item.securityBaselineRef))
      stageItemBaseline(
        workflow,
        item,
        captureSecurityBaseline(securityExecutionRoot(root, workflow)),
      );
  }
}

/**
 * A baseline the Security review can validate: complete file and dependency
 * snapshots. The reference records completeness, so no file is read here; a
 * missing or altered file fails the gate instead of being captured again,
 * which would replace the pre-Code state with the post-Code one.
 */
function isUsableBaseline(
  ref: Workflow["items"][number]["securityBaselineRef"],
): boolean {
  return isUsableBaselineRef(ref);
}

/**
 * ITEM-141 AC10/AC12: the workflow an operation writes, built on the workflow as
 * the transaction reads it under the lock. The operation prepared its item from a
 * copy read before the lock (`original` → `prepared`); only the fields it changed
 * are applied to the item as it is now. Every other item, and every other field
 * of this item (e.g. `tasks` edited meanwhile, which the direction revision does
 * not cover), stays as committed. A field the operation changed that was also
 * changed meanwhile is a real conflict: the change is refused and nothing is
 * written.
 */
function workflowWithOperationItem(
  current: Workflow | null,
  original: Item,
  prepared: Item,
  updatedAt: string,
): Workflow {
  const index = current?.items.findIndex((candidate) => candidate.id === prepared.id) ?? -1;
  if (!current || index < 0)
    throw new Error(`ITEM_NOT_FOUND: item ${prepared.id} não existe no estado atual do workspace.`);
  const now = current.items[index] as unknown as Record<string, unknown>;
  const was = original as unknown as Record<string, unknown>;
  const will = prepared as unknown as Record<string, unknown>;
  const merged: Record<string, unknown> = structuredClone(now);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const key of new Set([...Object.keys(was), ...Object.keys(will)])) {
    if (same(was[key], will[key])) continue;
    if (!same(now[key], was[key]))
      throw new Error(
        `ITEM_CHANGED_CONCURRENTLY: o campo ${key} do item ${prepared.id} mudou depois da leitura.`,
      );
    if (will[key] === undefined) delete merged[key];
    else merged[key] = structuredClone(will[key]);
  }
  return {
    ...current,
    items: current.items.map((candidate, at) =>
      at === index ? (merged as unknown as Item) : candidate,
    ),
    updatedAt,
  };
}

/**
 * The refusal code of a failed `workflowWithOperationItem`, when that is why the
 * transaction failed: passage and gate decision answer both the same way.
 */
function operationItemConflictCode(
  message: string,
): "ITEM_CHANGED_CONCURRENTLY" | "ITEM_NOT_FOUND" | undefined {
  if (message.startsWith("ITEM_CHANGED_CONCURRENTLY")) return "ITEM_CHANGED_CONCURRENTLY";
  if (message.startsWith("ITEM_NOT_FOUND")) return "ITEM_NOT_FOUND";
  return undefined;
}

/**
 * ITEM-141 AC8: the fields a claim sets on its item, copied from the item the
 * claim validated onto the same item as the transaction reads it. Nothing else of
 * the workflow comes from the copy read before the lock.
 */
function copyClaimFields(from: Item, to: Item): void {
  to.claimedBy = from.claimedBy;
  to.claimedAt = from.claimedAt;
  to.claimExecutorId = from.claimExecutorId;
  to.claimCapability = from.claimCapability;
  to.claimRevision = from.claimRevision;
  to.claimTtlMinutes = from.claimTtlMinutes;
  to.claimExpiresAt = from.claimExpiresAt;
  // The claim of the handoff recipient accepts the handoff (ITEM-56: late or on time).
  if (from.handoff && to.handoff && from.handoff.timestamp === to.handoff.timestamp)
    to.handoff = from.handoff;
  if (!to.workflowVersionId && from.workflowVersionId) {
    to.workflowVersionId = from.workflowVersionId;
    to.workflowVersionNumber = from.workflowVersionNumber;
  }
}

/** The idempotency store keeps the summary of a security review, never the report. */
function rememberIdempotentWithoutReport(
  root: string,
  input: OperationContext,
  value: OperationResult,
): OperationResult {
  const { securityReview: _report, ...stored } = value;
  rememberIdempotent(root, input, stored);
  return value;
}

/** Execute and persist the one canonical item-scoped Security report. */
export async function runSecurityReviewOperation(
  root: string,
  input: SecurityReviewInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "security_review" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Revisão de Security exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  const resolvedSecurityActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  const activeFlowForSecurity = resolveActiveFlow(workspaceRoot).flow;
  const securityOperation = activeFlowForSecurity?.operations.security_review;
  if (!activeFlowForSecurity || !securityOperation) {
    return rejected(
      workspaceRoot,
      before,
      "OPERATION_NOT_CONFIGURED",
      "O flow vigente não declara a operação security_review.",
      input,
      subject,
    );
  }
  if (
    !securityOperation.allowedInStages.includes("*") &&
    !securityOperation.allowedInStages.includes(item.stage)
  ) {
    return rejected(
      workspaceRoot,
      before,
      "SECURITY_STAGE_REQUIRED",
      `A operação security_review não é permitida no estágio "${item.stage}".`,
      input,
      subject,
    );
  }
  // AC4: the review needs a claim with this exact capability; say which.
  const securityClaim: RefusalGuidance | undefined =
    securityOperation.requiredCapability
      ? {
          nextCommand: claimCommand(
            item.id,
            resolvedSecurityActor,
            securityOperation.requiredCapability,
            input,
            before.revision,
          ),
        }
      : undefined;
  if (
    securityOperation.requiredCapability &&
    item.claimCapability !== securityOperation.requiredCapability
  ) {
    return rejected(
      workspaceRoot,
      before,
      "CAPABILITY_INVALID",
      `A operação security_review exige um claim com a capability "${securityOperation.requiredCapability}" (claim atual: ${item.claimCapability ?? "nenhum"}).`,
      input,
      subject,
      securityClaim,
    );
  }
  if (
    securityOperation.requiresClaim !== false &&
    (item.claimedBy !== resolvedSecurityActor ||
      item.claimExecutorId !== input.executorId)
  )
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_REQUIRED",
      `Actor e executor precisam possuir o claim vigente para executar security_review (claim atual: ${item.claimedBy ?? "nenhum"}/${item.claimExecutorId ?? "nenhum"}).`,
      input,
      subject,
      securityClaim,
    );
  const report = runScopedSecurityReview(
    securityExecutionRoot(workspaceRoot, workflow),
    item,
    securityPolicyFor(workspaceRoot),
  );
  // ITEM-88: the report goes to its own file; the item keeps its reference.
  // The file is written with workflow.json in one workspace transaction.
  const reviewRef = stageItemReview(workflow, item, report);
  const securitySummary = summarizeSecurityReview(report, reviewRef);
  workflow.updatedAt = new Date().toISOString();
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "security-review",
    itemId: item.id,
    skipAdapters: true,
    skipSitrep: true,
    skipLog: true,
    skipEngine: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision: before.revision,
  });
  if (!writeResult.ok) {
    return rejected(
      workspaceRoot,
      before,
      "SECURITY_REVIEW_WRITE_FAILED",
      writeResult.error ?? "Falha ao persistir a revisão de Security.",
      input,
      subject,
    );
  }
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "agent_execution_event", before, {
    outcome:
      report.blockingFindings.length > 0 || report.decision === "needs-review"
        ? "rejected"
        : "accepted",
    reasonCode: report.reasonCode,
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: { executorId: input.executorId, securitySummary },
  });
  return rememberIdempotentWithoutReport(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      report.blockingFindings.length > 0 || report.decision === "needs-review"
        ? "rejected"
        : "accepted",
      report.reasonCode,
      input.reason,
      after,
      { securityReview: report, securitySummary },
    ),
  );
}

export function completeAcOperation(
  root: string,
  input: CompleteAcInput,
): OperationResult {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const boundary = createWorkspaceBoundary(
    resolveWorkspaceRoot(root).workspaceDir,
  );
  const before = directionForRunAwareOperation(workspaceRoot, input);
  const subject = {
    itemId: input.itemId,
    acId: input.acId,
    operation: "complete_ac",
  };
  if (!input.itemId?.trim()) {
    return rejected(
      workspaceRoot,
      before,
      "ITEM_TARGET_REQUIRED",
      "Conclusão de AC exige itemId explícito.",
      input,
      subject,
    );
  }
  if (!before.item || before.item.id !== input.itemId) {
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      `Item alvo não encontrado: ${input.itemId}.`,
      input,
      subject,
    );
  }
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim()) {
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Conclusão de AC exige identidade do actor.",
      input,
      subject,
    );
  }

  const evidence = input.evidence.map((item) => item.trim()).filter(Boolean);
  if (evidence.length === 0) {
    return rejected(
      workspaceRoot,
      before,
      "REGRESSION_EVIDENCE_REQUIRED",
      "É obrigatória ao menos uma evidência verificável de regressão.",
      input,
      subject,
    );
  }
  const requestedAc = normalizeAcId(input.acId);
  const currentWorkflow = loadWorkflow(workspaceRoot);
  const currentItem = currentWorkflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const executorId =
    input.executorId?.trim() || currentItem?.claimExecutorId || "unknown";
  const claimExpiresAt = currentItem?.claimExpiresAt
    ? Date.parse(currentItem.claimExpiresAt)
    : Number.NaN;
  const resolvedActor = currentItem
    ? resolveOperationActor(workspaceRoot, input.actor, currentItem, executorId)
    : input.actor;
  if (
    !currentItem ||
    currentItem.claimedBy !== resolvedActor ||
    currentItem.claimExecutorId !== executorId
  ) {
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_REQUIRED",
      "Conclusão de AC exige claim vigente do actor e executor.",
      input,
      subject,
    );
  }
  if (!Number.isFinite(claimExpiresAt) || Date.now() >= claimExpiresAt) {
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_EXPIRED",
      "O lease do claim expirou; faça heartbeat ou novo claim.",
      input,
      subject,
    );
  }
  if (!before.pendingAC || normalizeAcId(before.pendingAC.id) !== requestedAc) {
    return rejected(
      workspaceRoot,
      before,
      "AC_NOT_CURRENT",
      `O AC solicitado não é o critério pendente vigente (${before.pendingAC?.id ?? "nenhum"}).`,
      input,
      subject,
    );
  }
  const spec = before.item?.spec;
  if (!spec || !/^[a-zA-Z0-9._-]+$/.test(spec)) {
    return rejected(
      workspaceRoot,
      before,
      "ACTIVE_SPEC_REQUIRED",
      "O item vigente não possui uma spec válida vinculada.",
      input,
      subject,
    );
  }

  const specDir = join(getLetraDir(workspaceRoot), "specs", spec);
  const specPath = boundary.assertPath(join(specDir, "spec.md"));
  if (!existsSync(specPath)) {
    return rejected(
      workspaceRoot,
      before,
      "ACTIVE_SPEC_REQUIRED",
      "A spec vigente não foi encontrada no workspace.",
      input,
      subject,
    );
  }
  const updatedSpec = markPendingAc(
    readFileSync(specPath, "utf-8"),
    requestedAc,
  );
  const acceptancePath = boundary.assertPath(join(specDir, "acceptance.md"));
  const updatedAcceptance = existsSync(acceptancePath)
    ? markPendingAc(readFileSync(acceptancePath, "utf-8"), requestedAc)
    : null;
  if (!updatedSpec && !updatedAcceptance) {
    return rejected(
      workspaceRoot,
      before,
      "AC_NOT_PENDING",
      "O AC solicitado não está pendente na spec vigente.",
      input,
      subject,
    );
  }
  // ITEM-139: the spec files change through the write gate, verified before the rename.
  const gate = writeGateFor(workspaceRoot);
  if (updatedSpec) gate.replaceFile(specPath, updatedSpec);
  if (updatedAcceptance) gate.replaceFile(acceptancePath, updatedAcceptance);

  const workflow = loadWorkflow(workspaceRoot);
  if (workflow?.tools?.length) {
    generateAdapters(workspaceRoot, workflow.tools, {
      source: "flow-ac",
      quiet: true,
      gate,
    });
  }
  const after = directionForRunAwareOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "agent_ac_completion_requested", before, {
    outcome: "accepted",
    reasonCode: "AC_COMPLETED",
    reason: input.reason,
    actor: input.actor,
    itemId: before.item?.id,
    acId: requestedAc,
    details: { spec, evidence, executorId, afterRevision: after.revision },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "AC_COMPLETED", input.reason, after),
  );
}

export async function requestTransitionOperation(
  root: string,
  input: RequestTransitionInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "request_transition" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim()) {
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Transição exige identidade do actor.",
      input,
      subject,
    );
  }
  if (input.force) {
    const forceCheck = requireLocalHumanStrict(
      workspaceRoot,
      input.actor,
      "workflow.transition.force",
    );
    if (forceCheck)
      return rejected(
        workspaceRoot,
        before,
        "ADMINISTRATIVE_OVERRIDE_REQUIRED",
        `Transição forçada exige actor humano verificável. ${forceCheck}`,
        input,
        subject,
      );
    if (!input.reason?.trim())
      return rejected(
        workspaceRoot,
        before,
        "ADMINISTRATIVE_OVERRIDE_REQUIRED",
        "Transição forçada exige motivo explícito.",
        input,
        subject,
      );
  }
  if (!before.item || before.item.id !== input.itemId) {
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_CURRENT",
      "A transição somente pode ser solicitada para o item vigente.",
      input,
      subject,
    );
  }
  // Review can deliberately create new acceptance criteria when it sends an
  // item back to Code. That is not a normal transition: it must carry the
  // reviewer identity, the corrections and the resulting implementer handoff.
  // Return this actionable code before inspecting pending ACs so every surface
  // directs callers to the one canonical rework operation.
  // YAML-driven: read rework config from flow definition instead of hardcoded stage/role names.
  const activeFlowForRework = resolveActiveFlow(workspaceRoot, {
    itemId: before.item.id,
    workflowVersionId: before.item.workflowVersionId,
  }).flow;
  const sourceStageDefForRework = activeFlowForRework?.stages.find(
    (s) => s.id === before.item?.stage,
  );
  if (sourceStageDefForRework?.rework?.target === input.targetStageId) {
    const resolvedActorForRework = resolveOperationActor(
      workspaceRoot,
      input.actor.trim(),
      before.item,
    );
    const isAllowedForRework =
      !sourceStageDefForRework.rework.allowed_actors?.length ||
      sourceStageDefForRework.rework.allowed_actors.includes(
        resolvedActorForRework,
      );
    if (isAllowedForRework) {
      return rejected(
        workspaceRoot,
        before,
        "REWORK_OPERATION_REQUIRED",
        `Retorno para "${sourceStageDefForRework.rework.target}" exige request_rework com critérios de aceitação explícitos.`,
        input,
        subject,
      );
    }
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_NOT_ALLOWED",
      `O actor "${resolvedActorForRework}" não está autorizado para o retrabalho declarado no estágio "${sourceStageDefForRework.id}".`,
      input,
      subject,
    );
  }

  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const resolvedActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
  );
  const activeFlow = item
    ? resolveActiveFlow(workspaceRoot, {
        itemId: item.id,
        workflowVersionId: item.workflowVersionId,
      }).flow
    : null;
  const sourceDefinition = activeFlow?.stages.find(
    (stage) => stage.id === item?.stage,
  );
  let target = activeFlow?.stages.find(
    (stage) => stage.id === input.targetStageId,
  );
  if (!workflow || !item || !sourceDefinition || !target) {
    return rejected(
      workspaceRoot,
      before,
      "INVALID_TRANSITION",
      "O item ou estágio de destino não existe no workflow vigente.",
      input,
      subject,
    );
  }
  const configuredTargets =
    sourceDefinition.transitions?.map((transition) => transition.target) ?? [];
  const configuredEdge = configuredTargets.includes(target.id);
  if (!configuredEdge) {
    return rejected(
      workspaceRoot,
      before,
      "TRANSITION_NOT_CONFIGURED",
      `O workflow vinculado não configura uma aresta de "${item.stage}" para "${target.id}".`,
      input,
      subject,
    );
  }
  // ITEM-69 (ADR D3): not even an administrative force skips the commitment
  // into `ready`; a declared edge policy governs the forced move as well.
  const requestedEdge = sourceDefinition.transitions?.find(
    (transition) => transition.target === target!.id,
  );
  const requestedEdgePolicy = declaredTransitionPolicy(sourceDefinition, target.id);
  const transitionRefusal =
    commitmentRefusal(
      target,
      requestedEdge?.commitment,
      input.force ? "transição forçada sem commitment" : "transição sem commitment",
    ) ??
    (() => {
      const edgePolicy = requestedEdgePolicy;
      return edgePolicy
        ? policyRefusal(
            workspaceRoot,
            edgePolicy,
            { actor: input.actor!, onBehalfOf: input.onBehalfOf, proof: input.proof },
            {
              operation: PRESENCE_OPERATIONS.transition,
              details: transitionPresenceDetails({
                itemId: item.id,
                from: sourceDefinition.id,
                to: target!.id,
                expectedRevision: input.expectedRevision,
              }),
            },
          )
        : null;
    })();
  if (transitionRefusal)
    return rejectedByPolicy(workspaceRoot, before, transitionRefusal, input, subject);
  const repetitionVersionId = item.workflowVersionId ?? activeFlow!.workflowVersionId ?? "unversioned";
  const repetition = evaluateTransitionRepetition({
    stages: activeFlow!.stages,
    workflowVersionId: repetitionVersionId,
    from: sourceDefinition.id,
    to: target.id,
    item: item as unknown as Record<string, unknown>,
  });
  if (repetition.outcome === "reject")
    return rejected(workspaceRoot, before, repetition.reasonCode, repetition.reason, input, subject);
  if (repetition.outcome === "wait-human")
    return rejected(workspaceRoot, before, "REPETITION_TIMEOUT_USE_PASSAGE", "A política de timeout exige a passagem canônica para registrar a Run aguardando decisão humana.", input, subject);
  let repetitionState = repetition.state;
  if (repetition.outcome === "redirect") {
    const redirectedTarget = activeFlow!.stages.find((stage) => stage.id === repetition.target);
    if (!redirectedTarget || !sourceDefinition.transitions?.some((edge) => edge.target === redirectedTarget.id))
      return rejected(workspaceRoot, before, "TRANSITION_TIMEOUT_TARGET_NOT_CONFIGURED", "O destino de timeout não é uma aresta declarada do estágio atual.", input, subject);
    const redirected = evaluateTransitionRepetition({
      stages: activeFlow!.stages,
      workflowVersionId: repetitionVersionId,
      from: sourceDefinition.id,
      to: redirectedTarget.id,
      item: { ...item, repetitionState } as unknown as Record<string, unknown>,
    });
    if (redirected.outcome !== "allow")
      return rejected(workspaceRoot, before, "TRANSITION_TIMEOUT_TARGET_POLICY_UNSUPPORTED", "O destino de timeout possui uma política de repetição que não pode ser resolvida como uma única passagem.", input, subject);
    target = redirectedTarget;
    repetitionState = redirected.state;
  }
  const ownsClaim = item?.claimedBy === input.actor;

  const targetDefinition = activeFlow?.stages.find(
    (stage) => stage.id === target.id,
  );

  // Check for valid handoff to target stage
  const hasValidHandoff =
    item?.handoff &&
    item.handoff.expiresAt &&
    Date.now() < Date.parse(item.handoff.expiresAt) &&
    (targetDefinition?.agents ?? []).includes(item.handoff.to);

  if (
    !input.actor.startsWith("human:") &&
    before.allowedStageIds.length > 0 &&
    !before.allowedStageIds.includes(target.id) &&
    !(ownsClaim && configuredEdge) &&
    !hasValidHandoff
  ) {
    return rejected(
      workspaceRoot,
      before,
      "STAGE_NOT_ALLOWED",
      "O papel vigente não permite transição para o estágio solicitado.",
      input,
      subject,
    );
  }
  // Gates protect exit from the current stage. The target stage's gate is
  // evaluated when that stage later hands off, so entering it remains valid.
  const blockingGate = sourceDefinition?.gate?.blocking
    ? sourceDefinition.gate
    : null;
  let gateCheckedCommit: string | undefined;
  if (blockingGate) {
    const checker = new GateChecker(workspaceRoot);
    const gateResult = checker.check(blockingGate.id, item);
    gateCheckedCommit = gateResult.checkedCommit;
    if (blockingGate.type === "human") {
      const gateHint = targetDefinition?.activity?.gate;
      const reviewHint = targetDefinition?.activity?.review;
      const enriched: AgentDirectionSnapshot = {
        ...before,
        allowedStageIds: targetDefinition
          ? [
              ...new Set(
                targetDefinition.roles.flatMap((role) => role.allowedStages),
              ),
            ]
          : before.allowedStageIds,
        prohibitions: [...(gateHint?.mustNotDo ?? reviewHint?.mustNotDo ?? [])],
        requiredEvidence: gateHint?.evidence ? [gateHint.evidence] : [],
      };
      (enriched as unknown as Record<string, unknown>).pendingAC = undefined;
      const entry = audit(workspaceRoot, "agent_transition_requested", before, {
        outcome: "approval-required",
        reasonCode: "HUMAN_APPROVAL_REQUIRED",
        reason: `O gate "${blockingGate.name}" exige decisão humana explícita.`,
        actor: input.actor,
        itemId: item.id,
        details: { from: item.stage, to: target.id, gateId: blockingGate.id },
      });
      return result(
        before,
        entry.id,
        "approval-required",
        "HUMAN_APPROVAL_REQUIRED",
        `O gate "${blockingGate.name}" exige decisão humana explícita.`,
        enriched,
      );
    }
    if (!gateResult.allowed) {
      return rejected(
        workspaceRoot,
        before,
        gateResult.reasonCode ?? "BLOCKING_GATE",
        gateResult.reason ??
          `O gate "${blockingGate.name}" deve ser satisfeito antes da transição.`,
        input,
        subject,
        gateChecksGuidance(workspaceRoot, item, gateResult, input),
      );
    }
  }

  // A blocking human gate is the explicit approval boundary for leaving a
  // stage (for example, approving a spec before implementation ACs can be
  // completed). Surface that decision before checking implementation ACs;
  // the authenticated gate decision performs the transition and keeps those
  // ACs pending for the destination stage.
  if (before.pendingAC && !input.force) {
    return rejected(
      workspaceRoot,
      before,
      "PENDING_ACCEPTANCE_CRITERIA",
      `O item ainda possui o critério pendente ${before.pendingAC.id}.`,
      input,
      subject,
    );
  }
  // Ordinary stage changes must carry destination identity, executor,
  // evidence and summary in one atomic passage operation. The only direct
  // transition retained is the separately authenticated administrative force.
  if (!input.force)
    return rejected(
      workspaceRoot,
      before,
      "CANONICAL_PASSAGE_REQUIRED",
      "Mudanças de estágio do workflow exigem a operação canônica de passagem, com destino, executor, resumo e evidências. Use request_passage; gates humanos e rework usam suas operações próprias.",
      input,
      subject,
    );

  item.repetitionState = repetitionState;
  const from = item.stage;
  // YAML-driven hooks: read on_enter hooks from flow definition instead of hardcoded stage names.
  const activeFlowForHooks = resolveActiveFlow(workspaceRoot).flow;
  const targetStageDefForHooks = activeFlowForHooks?.stages.find(
    (s) => s.id === target.id,
  );
  const onEnterHooks = targetStageDefForHooks?.hooks?.on_enter ?? [];
  for (const hook of onEnterHooks) {
    if (!hook.auto) continue;
    if (hook.requiresClaim && !ownsClaim) continue;
    if (hook.action === "capture_baseline" && !isUsableBaseline(item.securityBaselineRef)) {
      const executionRoot = securityExecutionRoot(workspaceRoot, workflow);
      stageItemBaseline(workflow, item, captureSecurityBaseline(executionRoot));
    }
  }
  item.stage = target.id;
  if (!item.workflowVersionId && activeFlow?.workflowVersionId) {
    item.workflowVersionId = activeFlow.workflowVersionId;
    item.workflowVersionNumber = activeFlow.workflowVersionNumber ?? undefined;
  }
  workflow.updatedAt = new Date().toISOString();
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-move",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision: before.revision,
  });
  if (!writeResult.ok) {
    return rejected(
      workspaceRoot,
      before,
      "TRANSITION_WRITE_FAILED",
      writeResult.error ?? "A persistência da transição falhou.",
      input,
      subject,
    );
  }
  // ITEM-87: the item reached a final stage, so its Runs end with it. The
  // workflow write above owns no Runs file; a failure here leaves what the
  // `close-orphan-runs` operation cleans, and is recorded in the audit.
  let closedRunIds: string[] = [];
  let closeRunsError: string | undefined;
  if (isFinalStage(activeFlow, target.id)) {
    try {
      closedRunIds = closeOpenRunsOfItem(
        workspaceRoot,
        item.id,
        target.id,
        `Item ${item.id} reached the final stage ${target.id} by transition.`,
      );
    } catch (error) {
      closeRunsError = error instanceof Error ? error.message : String(error);
    }
  }

  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "agent_transition_requested", before, {
    outcome: "accepted",
    reasonCode: "TRANSITION_COMPLETED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      from,
      to: target!.id,
      afterRevision: after.revision,
      administrativeOverride: input.force === true,
      ...(gateCheckedCommit ? { gateCheckedCommit } : {}),
      ...(closedRunIds.length > 0 ? { closedRunIds } : {}),
      ...(closeRunsError ? { closeRunsError } : {}),
      pendingAcBypassed: input.force ? (before.pendingAC?.id ?? null) : null,
      ...(sourceDefinition.transitions?.find((edge) => edge.target === target!.id)?.commitment === true
        ? { commitment: true }
        : {}),
      ...delegationDetails(workspaceRoot, input, requestedEdgePolicy),
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "TRANSITION_COMPLETED",
      input.reason,
      after,
    ),
  );
}

/** Atomically changes stage, hands the item to the next actor, releases the old claim and advances its active Run. */
export function requestPassageOperation(
  root: string,
  input: RequestPassageInput,
): OperationResult {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const subject = { itemId: input.itemId, operation: "request_passage" };
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForRunAwareOperation(workspaceRoot, input);
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Passagem exige identidade do actor.",
      input,
      subject,
    );

  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const resolvedActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  const activeFlow = item
    ? resolveActiveFlow(workspaceRoot, {
        itemId: item.id,
        workflowVersionId: item.workflowVersionId,
      }).flow
    : null;
  const source = activeFlow?.stages.find((stage) => stage.id === item?.stage);
  if (!workflow || !item || !activeFlow || !source)
    return rejected(
      workspaceRoot,
      before,
      "INVALID_TRANSITION",
      "O item ou estágio configurado não existe no workflow vinculado.",
      input,
      subject,
    );
  let humanRecipient = input.to === "human" || input.to.startsWith("human:");
  let effectiveTo = input.to;
  const destinationCandidates = activeFlow.stages.filter(
    (stage) =>
      (stage.agents ?? []).includes(input.to) &&
      (stage.id === source.id ||
        (source.transitions ?? []).some((edge) => edge.target === stage.id)),
  );
  let targetStageId =
    input.targetStageId ??
    (destinationCandidates.length === 1
      ? destinationCandidates[0].id
      : humanRecipient
        ? source.id
        : undefined);
  if (!targetStageId && destinationCandidates.length > 1)
    return rejected(
      workspaceRoot,
      before,
      "PASSAGE_TARGET_AMBIGUOUS",
      `O destino "${input.to}" corresponde a mais de um estágio de saída configurado (${destinationCandidates.map((stage) => stage.id).join(", ")}).`,
      input,
      subject,
    );
  if (!targetStageId)
    return rejected(
      workspaceRoot,
      before,
      "PASSAGE_TARGET_UNRESOLVED",
      `O destino "${input.to}" não corresponde a um estágio de saída configurado.`,
      input,
      subject,
    );
  let target = activeFlow.stages.find((stage) => stage.id === targetStageId);
  if (!target)
    return rejected(
      workspaceRoot,
      before,
      "INVALID_TRANSITION",
      "O estágio de destino não existe no workflow vinculado.",
      input,
      subject,
    );
  const requestedTarget = target;
  let sameStageHandoff = source.id === requestedTarget.id;
  let passageEdge = (source.transitions ?? []).find((edge) => edge.target === requestedTarget.id);
  let timeoutWaitHuman = false;
  const initialRepetitionState = (item.repetitionState && typeof item.repetitionState === "object" && !Array.isArray(item.repetitionState) ? item.repetitionState : {}) as Record<string, unknown>;
  let repetitionState = initialRepetitionState;
  if (!sameStageHandoff && passageEdge) {
    const repetitionVersionId = item.workflowVersionId ?? activeFlow.workflowVersionId ?? "unversioned";
    const repetition = evaluateTransitionRepetition({
      stages: activeFlow.stages,
      workflowVersionId: repetitionVersionId,
      from: source.id,
      to: requestedTarget.id,
      item: item as unknown as Record<string, unknown>,
    });
    if (repetition.outcome === "reject") return rejected(workspaceRoot, before, repetition.reasonCode, repetition.reason, input, subject);
    repetitionState = repetition.state;
    if (repetition.outcome === "wait-human") {
      timeoutWaitHuman = true;
      humanRecipient = true;
      effectiveTo = "human";
      target = source;
      targetStageId = source.id;
      sameStageHandoff = true;
    } else if (repetition.outcome === "redirect") {
      const redirectedTarget = activeFlow.stages.find((stage) => stage.id === repetition.target);
      if (!redirectedTarget || !(source.transitions ?? []).some((edge) => edge.target === redirectedTarget.id))
        return rejected(workspaceRoot, before, "TRANSITION_TIMEOUT_TARGET_NOT_CONFIGURED", "O destino de timeout não é uma aresta declarada do estágio atual.", input, subject);
      const redirected = evaluateTransitionRepetition({
        stages: activeFlow.stages,
        workflowVersionId: repetitionVersionId,
        from: source.id,
        to: redirectedTarget.id,
        item: { ...item, repetitionState } as unknown as Record<string, unknown>,
      });
      if (redirected.outcome !== "allow")
        return rejected(workspaceRoot, before, "TRANSITION_TIMEOUT_TARGET_POLICY_UNSUPPORTED", "O destino de timeout possui uma política de repetição que não pode ser resolvida como uma única passagem.", input, subject);
      target = redirectedTarget;
      targetStageId = redirectedTarget.id;
      passageEdge = (source.transitions ?? []).find((edge) => edge.target === redirectedTarget.id);
      repetitionState = redirected.state;
      sameStageHandoff = false;
    }
  }
  const blockingHumanGate = Boolean(
    source.gate?.blocking && source.gate.type === "human",
  );
  // Asking a person to decide is not the decision: the item waits in the gate's
  // own stage, and only `gate-decision` moves it. Nothing was traversed, so the
  // edge's repetition state stays as it was.
  if (humanRecipient && blockingHumanGate && !sameStageHandoff && passageEdge) {
    target = source;
    targetStageId = source.id;
    sameStageHandoff = true;
    repetitionState = initialRepetitionState;
  }
  if (!sameStageHandoff && before.pendingAC && passageEdge?.allowPendingAcceptanceCriteria !== true)
    return rejected(workspaceRoot, before, "PENDING_ACCEPTANCE_CRITERIA", `O item ainda possui o critério pendente ${before.pendingAC.id}; esta aresta não permite passagem com AC pendente.`, input, subject);
  if (
    !sameStageHandoff &&
    !(source.transitions ?? []).some((edge) => edge.target === target.id)
  )
    return rejected(
      workspaceRoot,
      before,
      "TRANSITION_NOT_CONFIGURED",
      `O workflow não configura a passagem de "${source.id}" para "${target.id}".`,
      input,
      subject,
    );
  const enteredEdge = sameStageHandoff
    ? undefined
    : (source.transitions ?? []).find((edge) => edge.target === target.id);
  const enteredEdgePolicy = sameStageHandoff
    ? null
    : declaredTransitionPolicy(source, target.id);
  if (!sameStageHandoff) {
    // ITEM-69: the `ready` queue is entered only by the commitment edge, and
    // an edge that declares a policy is governed by it (ADR D3, D6).
    const edgeRefusal =
      commitmentRefusal(target, enteredEdge?.commitment, "passagem sem commitment") ??
      (() => {
        const edgePolicy = enteredEdgePolicy;
        return edgePolicy
          ? policyRefusal(
              workspaceRoot,
              edgePolicy,
              { actor: input.actor, onBehalfOf: input.onBehalfOf, proof: input.proof },
              {
                operation: PRESENCE_OPERATIONS.transition,
                details: transitionPresenceDetails({
                  itemId: item.id,
                  from: source.id,
                  to: target.id,
                  expectedRevision: input.expectedRevision,
                }),
              },
            )
          : null;
      })();
    if (edgeRefusal)
      return rejectedByPolicy(workspaceRoot, before, edgeRefusal, input, subject);
  }
  const passageOperation = activeFlow?.operations.handoff;
  if (
    passageOperation &&
    !passageOperation.allowedInStages.includes("*") &&
    !passageOperation.allowedInStages.includes(source.id)
  )
    return rejected(
      workspaceRoot,
      before,
      "HANDOFF_STAGE_NOT_ALLOWED",
      `A operação de passagem não é permitida no estágio de origem "${source.id}".`,
      input,
      subject,
    );
  if (
    passageOperation?.allowedActors.length &&
    !passageOperation.allowedActors.includes(input.actor.trim())
  )
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_NOT_ALLOWED",
      `O solicitante "${input.actor.trim()}" não está autorizado a solicitar passagem.`,
      input,
      subject,
    );
  const claimHolder = item.claimedBy;
  if (!claimHolder || !item.claimExecutorId || item.claimExecutorId !== input.executorId)
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_REQUIRED",
      "A passagem exige claim vigente do executor de origem.",
      input,
      subject,
    );
  if (
    !item.claimExpiresAt ||
    !Number.isFinite(Date.parse(item.claimExpiresAt)) ||
    Date.now() >= Date.parse(item.claimExpiresAt)
  )
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_EXPIRED",
      "O claim expirou antes da passagem.",
      input,
      subject,
    );
  const sourceRole = source.roles.find((role) => role.id === claimHolder);
  // ITEM-45: the claim to renew is the holder's, with the capability the
  // passage needs when the role has it, else the stage's own work; no command
  // when neither is known.
  const passageClaim: RefusalGuidance = (() => {
    const capability = [
      passageOperation?.requiredCapability,
      requiredCapability("request_passage", source.id, activeFlow),
    ].find(
      (candidate) =>
        candidate && (sourceRole?.capabilities ?? []).includes(candidate),
    );
    return capability
      ? {
          nextCommand: claimCommand(
            item.id,
            claimHolder,
            capability,
            input,
            before.revision,
          ),
        }
      : {};
  })();
  if (
    sourceRole?.capabilities.length &&
    (!item.claimCapability ||
      !sourceRole.capabilities.includes(item.claimCapability))
  )
    return rejected(
      workspaceRoot,
      before,
      "CAPABILITY_INVALID",
      `A capability do claim de origem não está autorizada para o papel "${claimHolder}".`,
      input,
      subject,
      passageClaim,
    );
  if (
    passageOperation?.requiredCapability &&
    item.claimCapability !== passageOperation.requiredCapability
  )
    return rejected(
      workspaceRoot,
      before,
      "CAPABILITY_INVALID",
      `A operação de passagem exige a capability "${passageOperation.requiredCapability}".`,
      input,
      subject,
      passageClaim,
    );
  if (passageOperation?.requiresClaim === true && !item.claimCapability)
    return rejected(
      workspaceRoot,
      before,
      "CAPABILITY_INVALID",
      "A operação de passagem exige um claim com capability autorizada.",
      input,
      subject,
      passageClaim,
    );
  if (!humanRecipient && !(target.agents ?? []).includes(effectiveTo))
    return rejected(
      workspaceRoot,
      before,
      "DESTINATION_ACTOR_NOT_ALLOWED",
      `O actor "${effectiveTo}" não está atribuído ao estágio "${target.id}".`,
      input,
      subject,
    );
  if (humanRecipient && !blockingHumanGate && !timeoutWaitHuman)
    return rejected(
      workspaceRoot,
      before,
      "HUMAN_HANDOFF_REQUIRES_BLOCKING_GATE",
      "Handoff para uma pessoa exige gate humano bloqueante configurado no estágio.",
      input,
      subject,
    );
  const destinationRole = target.roles.find((role) => role.id === effectiveTo);
  if (
    destinationRole?.allowedStages.length &&
    !destinationRole.allowedStages.includes(target.id)
  )
    return rejected(
      workspaceRoot,
      before,
      "DESTINATION_ACTOR_NOT_ALLOWED",
      `O papel "${effectiveTo}" não está habilitado para executar o estágio de destino "${target.id}".`,
      input,
      subject,
    );
  if (
    item.handoff &&
    Number.isFinite(Date.parse(item.handoff.expiresAt)) &&
    Date.parse(item.handoff.expiresAt) > Date.now() &&
    item.handoff.executorId !== input.executorId &&
    item.handoff.to !== resolvedActor
  )
    return rejected(
      workspaceRoot,
      before,
      "HANDOFF_CONFLICT",
      "Já existe um handoff ativo para outro executor.",
      input,
      subject,
    );
  if (!input.summary?.trim())
    return rejected(
      workspaceRoot,
      before,
      "HANDOFF_SUMMARY_REQUIRED",
      "A passagem exige um resumo do handoff.",
      input,
      subject,
    );
  const structuredEvidence: HandoffEvidence[] = [];
  const boundary = createWorkspaceBoundary(
    resolveWorkspaceRoot(root).workspaceDir,
  );
  for (const evidence of input.evidence ?? []) {
    const value =
      typeof evidence === "string" ? evidence.trim() : evidence.value?.trim();
    const kind =
      typeof evidence === "string" ? evidenceKind(value) : evidence.kind;
    const evidenceSource =
      typeof evidence === "string" ? "passage" : evidence.source?.trim();
    if (!value || !evidenceSource)
      return rejected(
        workspaceRoot,
        before,
        "EVIDENCE_INVALID",
        "Cada evidência precisa de valor e origem.",
        input,
        subject,
      );
    if (kind === "file" || kind === "diff" || kind === "artifact") {
      try {
        const path = boundary.assertPath(value);
        if (existsSync(path) && statSync(path).isSymbolicLink())
          throw new Error("symlink");
      } catch {
        return rejected(
          workspaceRoot,
          before,
          "EVIDENCE_PATH_OUTSIDE_WORKSPACE",
          "Path da evidência fora do workspace autorizado.",
          input,
          subject,
        );
      }
    }
    structuredEvidence.push(
      typeof evidence === "string"
        ? {
            kind,
            value,
            source: evidenceSource,
            observedAt: new Date().toISOString(),
            sha256: createHash("sha256").update(value).digest("hex"),
          }
        : {
            ...evidence,
            kind,
            value,
            source: evidenceSource,
            observedAt: evidence.observedAt ?? new Date().toISOString(),
            sha256:
              evidence.sha256 ??
              createHash("sha256").update(value).digest("hex"),
          },
    );
  }
  let gateCheckedCommit: string | undefined;
  if (source.gate?.blocking && !humanRecipient) {
    const gate = new GateChecker(workspaceRoot).checkHandoffAllowed(
      source.gate.id,
      item,
    );
    if (!gate.allowed)
      return rejected(
        workspaceRoot,
        before,
        gate.reasonCode ?? "BLOCKING_GATE",
        gate.reason ?? `O gate "${source.gate.name}" bloqueia a passagem.`,
        input,
        subject,
        gateChecksGuidance(workspaceRoot, item, gate, input),
      );
    gateCheckedCommit = gate.checkedCommit;
  }
  const activeRuns = readExecutionRuns(workspaceRoot).runs.filter(
    (run) => run.itemId === item.id && isRunActiveForDirection(run),
  );
  if (activeRuns.length > 1)
    return rejected(
      workspaceRoot,
      before,
      "RUN_SELECTION_REQUIRED",
      "Mais de uma Run ativa corresponde ao item; selecione uma Run antes da passagem.",
      input,
      subject,
    );
  const activeRun = activeRuns[0];
  if (timeoutWaitHuman && !activeRun)
    return rejected(
      workspaceRoot,
      before,
      "RUN_REQUIRED_FOR_TIMEOUT_WAIT_HUMAN",
      "A política wait-human exige uma Run ativa para persistir a espera humana.",
      input,
      subject,
    );
  if (
    activeRun &&
    (activeRun.binding.roleId !== claimHolder ||
      activeRun.binding.executorId !== item.claimExecutorId ||
      activeRun.workflowStageId !== source.id ||
      activeRun.workflowVersionId !== item.workflowVersionId)
  )
    return rejected(
      workspaceRoot,
      before,
      "RUN_BINDING_MISMATCH",
      "A Run ativa não corresponde ao actor, executor, estágio e versão vinculados ao claim de origem.",
      input,
      subject,
    );
  const now = new Date();
  const transactionId = `passage-${randomUUID()}`;
  const nextWorkflow = structuredClone(workflow);
  const nextItem = nextWorkflow.items.find(
    (candidate) => candidate.id === item.id,
  )!;
  const expiry = new Date(
    now.getTime() + (input.ttlMinutes ?? 30) * 60_000,
  ).toISOString();
  if (nextItem.handoff) {
    const priorExpiry = Date.parse(nextItem.handoff.expiresAt);
    const priorStatus =
      nextItem.handoff.status ??
      (Number.isFinite(priorExpiry) && priorExpiry <= now.getTime()
        ? "expired"
        : "superseded");
    nextItem.handoffHistory = [
      ...(nextItem.handoffHistory ?? []),
      { ...nextItem.handoff, status: priorStatus },
    ];
  }
  nextItem.stage = target.id;
  nextItem.repetitionState = repetitionState as NonNullable<Item["repetitionState"]>;
  nextItem.handoff = {
    from: claimHolder,
    to: effectiveTo,
    summary: timeoutWaitHuman ? `${input.summary.trim()} (timeout policy: waiting for human)` : input.summary.trim(),
    evidence: structuredEvidence.map((entry) => entry.value),
    timestamp: now.toISOString(),
    expiresAt: expiry,
    executorId: input.executorId,
  };
  delete nextItem.claimedBy;
  delete nextItem.claimedAt;
  delete nextItem.claimExecutorId;
  delete nextItem.claimCapability;
  delete nextItem.claimRevision;
  delete nextItem.claimExpiresAt;
  delete nextItem.claimTtlMinutes;
  nextWorkflow.updatedAt = now.toISOString();
  // ITEM-87: leaving for a final stage ends every active Run of the item in
  // the same commit; there is nothing left for them to queue for.
  const passageFinal = !sameStageHandoff && isFinalStage(activeFlow, target.id);
  const nextRunBase: RunEntity | undefined = activeRun
    ? {
        ...activeRun,
        binding: activeRun.binding,
        workflowStageId: target.id,
        authorization: {
          ...activeRun.authorization,
          kind: "handoff",
          actorId: effectiveTo,
          referenceId: transactionId,
          grantedAt: now.toISOString(),
          revision: before.revision,
        },
        handoffs: [
          ...activeRun.handoffs,
          {
            itemId: item.id,
            fromActorId: claimHolder,
            toActorId: effectiveTo,
            evidenceIds: structuredEvidence.map(
              (entry) => entry.sha256 ?? entry.value,
            ),
            createdAt: now.toISOString(),
            expiresAt: expiry,
            fromStageId: source.id,
            toStageId: target.id,
            transitionId: `${source.id}->${target.id}`,
            summary: timeoutWaitHuman ? `${input.summary.trim()} (timeout policy: waiting for human)` : input.summary.trim(),
            reason: input.reason,
          },
        ],
        cycle: { ...activeRun.cycle, endedAt: now.toISOString() },
        lease: null,
        revision: activeRun.revision + 1,
        updatedAt: now.toISOString(),
        status: humanRecipient ? "waiting-human" : "queued",
      }
    : undefined;
  const passageSummary = `Item ${item.id} reached the final stage ${target.id} by passage.`;
  const nextRun =
    nextRunBase && passageFinal
      ? closeRunForFinalStage(nextRunBase, now.toISOString(), passageSummary, {
          alreadyRevised: true,
        })
      : nextRunBase;
  const closedByPassage: RunEntity[] = passageFinal
    ? readExecutionRuns(workspaceRoot).runs
        .filter(
          (run) =>
            run.itemId === item.id && run.id !== nextRun?.id && isOpenRun(run),
        )
        .map((run) =>
          closeRunForFinalStage(run, now.toISOString(), passageSummary, {
            stageId: target.id,
          }),
        )
    : [];
  const specContent = item.spec
    ? (() => {
        try {
          return readFileSync(
            join(getLetraDir(workspaceRoot), "specs", item.spec, "spec.md"),
            "utf8",
          );
        } catch {
          return null;
        }
      })()
    : null;
  const baseAfter = createAgentDirectionSnapshot({
    workspaceRoot,
    workflow: nextWorkflow,
    flow: activeFlow,
    specContent,
    currentItemId: item.id,
  });
  let after = baseAfter;
  if (nextRun && nextRun.status !== "completed") {
    const semantic = {
      schemaVersion: baseAfter.schemaVersion,
      source: baseAfter.source,
      mode: baseAfter.mode,
      run: {
        id: nextRun.id,
        itemId: nextRun.itemId,
        executorId: nextRun.binding.executorId,
        workflowVersionId: nextRun.workflowVersionId,
        status: nextRun.status,
      },
      item: baseAfter.item,
      roleIds: baseAfter.roleIds,
      allowedStageIds: baseAfter.allowedStageIds,
      objective: baseAfter.objective,
      pendingAC: baseAfter.pendingAC,
      commands: baseAfter.commands,
      operations: baseAfter.operations,
      gates: baseAfter.gates,
      references: baseAfter.references,
      prohibitions: baseAfter.prohibitions,
      requiredEvidence: baseAfter.requiredEvidence,
      nextActions: baseAfter.nextActions,
      warnings: baseAfter.warnings,
      governanceReferences: baseAfter.governanceReferences,
      constitutionVersion: baseAfter.constitutionVersion,
    };
    after = {
      ...baseAfter,
      run: semantic.run,
      revision: `sha256:${createHash("sha256").update(JSON.stringify(semantic)).digest("hex")}`,
    };
    // ITEM-39: an active Run is seen through its assigned direction (what the
    // next operation compares); a predicted bare Run revision never matched it.
    if (isRunActiveForDirection(nextRun)) after = withRunAssignment(after, nextRun.id);
  }
  const reasonCode = timeoutWaitHuman
    ? "REPETITION_TIMEOUT_WAITING_HUMAN"
    : humanRecipient
      ? "HUMAN_GATE_WAITING"
      : "PASSAGE_COMPLETED";
  const entry = createLogEntry("agent_execution_event", input.reason, {
    itemId: item.id,
    details: {
      adapter: auditAdapter(input.actor),
      by: input.actor,
      revision: before.revision,
      outcome: "accepted",
      reasonCode,
      from: item.stage,
      to: target.id,
      handoffTo: effectiveTo,
      executorId: input.executorId,
      runId: nextRun?.id,
      transactionId,
      ...(gateCheckedCommit ? { gateCheckedCommit } : {}),
      ...(enteredEdge?.commitment === true ? { commitment: true } : {}),
      ...delegationDetails(workspaceRoot, input, enteredEdgePolicy),
    },
  });
  const output = result(
    before,
    entry.id,
    "accepted",
    reasonCode,
    input.reason,
    after,
  );
  try {
    // ITEM-140: workflow, Runs, idempotency record and audit are one change of
    // the operational store, decided under its lock against the committed state.
    operationalStore(workspaceRoot).apply({
      transactionId,
      decide: (current) => {
        const directionNow = directionForRunAwareOperation(workspaceRoot, input);
        if (directionNow.revision !== before.revision)
          throw new Error("DIRECTION_STALE");
        if (activeRun) {
          const currentRun = current.runs.find((run) => run.id === activeRun.id);
          if (!currentRun || currentRun.revision !== activeRun.revision)
            throw new Error("RUN_REVISION_CONFLICT");
        }
        const runsChanged = Boolean(nextRun) || closedByPassage.length > 0;
        return {
          result: undefined,
          workflow: workflowWithOperationItem(
            current.workflow,
            item,
            nextItem,
            nextWorkflow.updatedAt ?? now.toISOString(),
          ),
          ...(runsChanged
            ? {
                runs: current.runs.map(
                  (run) =>
                    closedByPassage.find((closed) => closed.id === run.id) ??
                    (run.id === nextRun?.id ? nextRun : run),
                ),
              }
            : {}),
          audit: [entry],
          ...(input.idempotencyKey?.trim()
            ? {
                remember: {
                  key: input.idempotencyKey,
                  record: idempotencyRecordFor(input, output),
                },
              }
            : {}),
        };
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof StorageError && error.message === "IDEMPOTENCY_STORE_INVALID")
      return rejected(
        workspaceRoot,
        before,
        "IDEMPOTENCY_STORE_INVALID",
        "O arquivo de idempotência não é JSON válido.",
        input,
        subject,
      );
    // The commit point is the linearization point: a change the store reports
    // as committed is durable even though the store failed after it.
    const replayAfterRecovery = replayIdempotent(workspaceRoot, input);
    if (replayAfterRecovery) return replayAfterRecovery;
    if (error instanceof StorageError && error.code === "COMMITTED") return output;
    // A conflict on the operation's own item is a refusal like any other: audited,
    // with the direction to read again (same answer as the gate decision).
    const conflict = operationItemConflictCode(message);
    if (conflict) return rejected(workspaceRoot, before, conflict, message, input, subject);
    const code = message.startsWith("DIRECTION_STALE")
      ? "DIRECTION_STALE"
      : message.startsWith("RUN_REVISION_CONFLICT") ||
          message.startsWith("WORKSPACE_TRANSACTION_CAS_CONFLICT")
        ? "CAS_CONFLICT"
        : "PASSAGE_COMMIT_FAILED";
    return result(before, "not-committed", "rejected", code, message);
  }
  return output;
}

export async function activateWorkOperation(
  root: string,
  input: ActivateWorkInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "activate_work" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Ativação exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const flow = resolveActiveFlow(workspaceRoot).flow;
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  // AC1: every cause gets its own code; the suggested command is a diagnosis
  // the agent may run.
  const diagnose: RefusalGuidance = {
    nextCommand: "letra doctor",
    humanRequired: true,
  };
  if (!workflow)
    return rejected(
      workspaceRoot,
      before,
      "FLOW_NOT_LOADED",
      "O workspace não possui workflow carregável; nada pode ser ativado.",
      input,
      subject,
      diagnose,
    );
  if (!item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      `O item ${input.itemId} não existe no workspace.`,
      input,
      subject,
      { nextCommand: "letra flow backlog list", humanRequired: true },
    );
  const initial = flow?.stages
    .filter((stage) => stage.roleIds.length > 0 && stage.id !== item.stage)
    .sort((left, right) => left.order - right.order)[0];
  const flowWarning = flow?.warnings.find(
    (warning) =>
      warning.code === "HARNESS_UNAVAILABLE" ||
      warning.code === "TEMPLATE_NOT_FOUND",
  );
  // A fallback flow built because the harness or template did not load has no
  // roles, which used to surface as "only Backlog items can be activated".
  if (!flow || (!initial && flow.source === "legacy-fallback" && flowWarning))
    return rejected(
      workspaceRoot,
      before,
      "FLOW_NOT_LOADED",
      `O flow vigente não carregou${flowWarning ? `: ${flowWarning.message}` : "."} Sem ele não há estágio com papel para receber o item.`,
      input,
      subject,
      diagnose,
    );
  const current = flow.stages.find((stage) => stage.id === item.stage);
  if (!current)
    return rejected(
      workspaceRoot,
      before,
      "ACTIVATION_NOT_ALLOWED",
      `O estágio "${item.stage}" do item ${item.id} não existe no flow vigente.`,
      input,
      subject,
      diagnose,
    );
  if (current.roleIds.length > 0)
    return rejected(
      workspaceRoot,
      before,
      "ACTIVATION_NOT_ALLOWED",
      `O item ${item.id} já está ativo no estágio "${current.id}" (papéis: ${current.roleIds.join(", ")}); só itens no Backlog sem responsável são ativados.`,
      input,
      subject,
      { nextCommand: `letra direction --item ${item.id} --json` },
    );
  if (!initial)
    return rejected(
      workspaceRoot,
      before,
      "NO_INITIAL_STAGE",
      "Nenhum estágio do flow vigente tem papel configurado para receber o item.",
      input,
      subject,
      diagnose,
    );
  // ITEM-69: activation is the `activate` action of the source stage (it is
  // not a declared transition: the target is the first stage with a role).
  const activatePolicy = stageActionPolicy(current, "activate");
  const activationRefusal =
    commitmentRefusal(initial, false, "ativação") ??
    policyRefusal(
      workspaceRoot,
      activatePolicy,
      { actor: input.actor, onBehalfOf: input.onBehalfOf, proof: input.proof },
      {
        operation: PRESENCE_OPERATIONS.activate,
        details: itemActionPresenceDetails({
          itemId: item.id,
          expectedRevision: input.expectedRevision,
        }),
      },
    );
  if (activationRefusal)
    return rejectedByPolicy(workspaceRoot, before, activationRefusal, input, subject);
  const actor = initial.roleIds[0];
  if (!actor)
    return rejected(
      workspaceRoot,
      before,
      "NO_COMPATIBLE_BINDING",
      "O estágio inicial não possui uma persona permitida.",
      input,
      subject,
    );
  const now = new Date();
  item.stage = initial.id;
  item.handoff = {
    from: input.actor,
    to: actor,
    summary: isVerifiedLocalHuman(workspaceRoot, input.actor)
      ? `Ativação humana: ${input.reason}`
      : `Ativação por ${input.actor}: ${input.reason}`,
    evidence: [
      isVerifiedLocalHuman(workspaceRoot, input.actor)
        ? "activation:human-approved"
        : "activation:workflow-policy",
    ],
    timestamp: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
  };
  item.claimedBy = undefined;
  item.claimedAt = undefined;
  item.claimExpiresAt = undefined;
  item.claimExecutorId = undefined;
  item.claimCapability = undefined;
  item.claimRevision = undefined;
  item.claimTtlMinutes = undefined;
  workflow.updatedAt = now.toISOString();
  const expectedRevision = directionForOperation(workspaceRoot, input).revision;
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-handoff",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision,
  });
  if (!writeResult.ok)
    return rejected(
      workspaceRoot,
      before,
      "ACTIVATION_WRITE_FAILED",
      writeResult.error ?? "Falha ao persistir a ativação.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "handoff", before, {
    outcome: "accepted",
    reasonCode: "WORK_ACTIVATED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      from: current.id,
      to: initial.id,
      handoffTo: actor,
      afterRevision: after.revision,
      ...delegationDetails(workspaceRoot, input, activatePolicy),
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "WORK_ACTIVATED", input.reason, after),
  );
}

export async function releaseClaimOperation(
  root: string,
  input: ReleaseClaimInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "release_claim" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Release exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  const resolvedReleaseActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
  );
  if (item.claimedBy && item.claimedBy !== resolvedReleaseActor)
    return rejected(
      workspaceRoot,
      before,
      "CLAIM_CONFLICT",
      "Somente o actor do claim pode liberá-lo.",
      input,
      subject,
    );
  const releasedExecutorId = item.claimExecutorId;
  item.claimedBy = undefined;
  item.claimedAt = undefined;
  item.claimExpiresAt = undefined;
  item.claimExecutorId = undefined;
  item.claimCapability = undefined;
  item.claimRevision = undefined;
  item.claimTtlMinutes = undefined;
  workflow.updatedAt = new Date().toISOString();
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-release",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision: before.revision,
  });
  if (!writeResult.ok)
    return rejected(
      workspaceRoot,
      before,
      "RELEASE_WRITE_FAILED",
      writeResult.error ?? "Falha ao liberar claim.",
      input,
      subject,
    );
  let after = directionForOperation(workspaceRoot, input);
  const run = releasedExecutorId
    ? readExecutionRuns(workspaceRoot).runs.find(
        (entry) =>
          entry.itemId === item.id &&
          entry.binding.executorId === releasedExecutorId &&
          entry.status === "running",
      )
    : null;
  if (run) {
    const now = new Date().toISOString();
    try {
      const updated = updateExecutionRun(
        workspaceRoot,
        run.id,
        run.revision,
        (current) => ({
          ...current,
          lease: null,
          cycle: { ...current.cycle, endedAt: now },
          revision: current.revision + 1,
          directionRevision: after.revision,
          updatedAt: now,
          status: "completed",
          result: {
            outcome: "cancelled",
            finishedAt: now,
            summary: input.reason,
            evidenceIds: current.evidence.map((evidence) => evidence.id),
          },
        }),
      );
      after = resolveOperationDirection(workspaceRoot, { runId: updated.id });
    } catch (error) {
      return rejected(
        workspaceRoot,
        before,
        "RUN_RELEASE_WRITE_FAILED",
        error instanceof Error ? error.message : "Falha ao liberar a Run.",
        input,
        subject,
      );
    }
  }
  const entry = audit(workspaceRoot, "agent_claim_requested", before, {
    outcome: "accepted",
    reasonCode: "CLAIM_RELEASED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    // ITEM-96: the executor whose claim this released, for the audit.
    details: { executorId: releasedExecutorId ?? null },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(before, entry.id, "accepted", "CLAIM_RELEASED", input.reason, after),
  );
}

/** Recover every expired persisted lease after a dispatcher restart. */
export async function reclaimExpiredClaimsOperation(
  root: string,
  input: ReclaimExpiredClaimsInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  // The direction the operations compare, also at the workspace scope: the write below checks that same one.
  const before = directionForOperation(workspaceRoot, input);
  const subject = {
    ...(input.itemId ? { itemId: input.itemId } : {}),
    operation: "reclaim_expired_claims",
  };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.startsWith("system:"))
    return rejected(
      workspaceRoot,
      before,
      "SYSTEM_ACTOR_REQUIRED",
      "Recovery automática exige identidade system verificável.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  if (!workflow)
    return rejected(
      workspaceRoot,
      before,
      "WORKFLOW_NOT_FOUND",
      "Workflow não encontrado.",
      input,
      subject,
    );
  const now = Date.now();
  const reclaimed: string[] = [];
  const expiredHandoffs: string[] = [];
  // ITEM-96: what each lapsed reservation was, for the audit entry of its return to the pool.
  const lapsedReservations = new Map<string, { from: string; to: string; expiresAt: string }>();
  for (const item of workflow.items) {
    if (input.itemId && item.id !== input.itemId) continue;
    const expiry = item.claimExpiresAt
      ? Date.parse(item.claimExpiresAt)
      : Number.NaN;
    const claimExpired = Boolean(
      item.claimedBy && Number.isFinite(expiry) && now >= expiry,
    );
    const handoffExpiry = item.handoff?.expiresAt
      ? Date.parse(item.handoff.expiresAt)
      : Number.NaN;
    const handoffExpired = Boolean(
      item.handoff && Number.isFinite(handoffExpiry) && now >= handoffExpiry,
    );
    if (!claimExpired && !handoffExpired) continue;
    if (claimExpired) {
      for (const key of [
        "claimedBy",
        "claimedAt",
        "claimExpiresAt",
        "claimExecutorId",
        "claimCapability",
        "claimRevision",
        "claimTtlMinutes",
        "activityStatus",
        "activityStartedAt",
        "lastHeartbeatAt",
      ] as const)
        item[key] = undefined;
      reclaimed.push(item.id);
    }
    if (handoffExpired && item.handoff) {
      item.handoffHistory = [
        ...(item.handoffHistory ?? []),
        { ...item.handoff, status: "expired" },
      ];
      lapsedReservations.set(item.id, {
        from: item.handoff.from,
        to: item.handoff.to,
        expiresAt: item.handoff.expiresAt,
      });
      delete item.handoff;
      expiredHandoffs.push(item.id);
    }
  }
  if (reclaimed.length === 0 && expiredHandoffs.length === 0)
    return result(
      before,
      "reclaim-none",
      "accepted",
      "NO_EXPIRED_CLAIMS",
      "Nenhum claim ou handoff expirado para recuperar.",
      before,
    );
  workflow.updatedAt = new Date().toISOString();
  const write = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "orchestrator-reclaim",
    itemId: input.itemId,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    expectedRevision: before.revision,
  });
  if (!write.ok)
    return rejected(
      workspaceRoot,
      before,
      write.error?.startsWith("DIRECTION_STALE")
        ? "DIRECTION_STALE"
        : "RECLAIM_WRITE_FAILED",
      write.error ?? "Falha ao recuperar claims expirados.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "item_reclaim", before, {
    outcome: "accepted",
    reasonCode: "CLAIMS_RECLAIMED",
    reason: input.reason,
    actor: input.actor,
    itemId: input.itemId,
    details: { itemIds: reclaimed, expiredHandoffItemIds: expiredHandoffs },
  });
  // ITEM-96: each lapsed reservation is its own audited event, with the reason, so the pool is explicit.
  for (const [id, lapsed] of lapsedReservations) {
    audit(workspaceRoot, "item_reclaim", before, {
      outcome: "accepted",
      reasonCode: "HANDOFF_RETURNED_TO_POOL",
      reason: `A reserva do handoff de ${lapsed.from} para ${lapsed.to} venceu em ${lapsed.expiresAt} sem claim; o item voltou ao pool do papel.`,
      actor: input.actor,
      itemId: id,
      details: { from: lapsed.from, to: lapsed.to, expiresAt: lapsed.expiresAt },
    });
  }
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "CLAIMS_RECLAIMED",
      input.reason,
      after,
    ),
  );
}

/** Roll back a pending handoff without recreating a second claim state. */
export async function rollbackHandoffOperation(
  root: string,
  input: RollbackHandoffInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "rollback_handoff" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Rollback exige identidade do actor.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item)
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  if (!item.handoff)
    return rejected(
      workspaceRoot,
      before,
      "HANDOFF_NOT_FOUND",
      "O item não possui handoff pendente.",
      input,
      subject,
    );
  const previousTo = item.handoff.to;
  const previousFrom = item.handoff.from;
  const previousExecutor = item.handoff.executorId;
  item.handoffHistory = [
    ...(item.handoffHistory ?? []),
    { ...item.handoff, status: "cancelled" },
  ];
  item.handoff = undefined;
  item.claimedBy = previousFrom;
  item.claimedAt = new Date().toISOString();
  item.claimExecutorId = previousExecutor;
  workflow.updatedAt = new Date().toISOString();
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-handoff-rollback",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision: before.revision,
  });
  if (!writeResult.ok)
    return rejected(
      workspaceRoot,
      before,
      "ROLLBACK_WRITE_FAILED",
      writeResult.error ?? "Falha ao desfazer handoff.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "handoff_rollback", before, {
    outcome: "accepted",
    reasonCode: "HANDOFF_ROLLED_BACK",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      previousFrom,
      previousTo,
      previousExecutor,
      afterRevision: after.revision,
      cancelledHandoff: true,
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "HANDOFF_ROLLED_BACK",
      input.reason,
      after,
    ),
  );
}

function appendReviewAcceptanceCriteria(
  workspaceRoot: string,
  specPath: string,
  acceptancePath: string | null,
  criteria: RequestReworkInput["acceptanceCriteria"],
): string[] {
  const current = readFileSync(specPath, "utf8");
  const used = new Set(
    [...current.matchAll(/\bAC(\d+)\b/gi)].map((match) => `AC${match[1]}`),
  );
  let next = Math.max(0, ...[...used].map((id) => Number(id.slice(2)))) + 1;
  const normalized = criteria.map((criterion) => {
    const description = criterion.description.trim();
    if (!description)
      throw new Error("Todo apontamento de retrabalho precisa de descrição.");
    let id = criterion.id?.trim().toUpperCase();
    if (id && !/^AC\d+$/.test(id))
      throw new Error(`Identificador de AC inválido: ${id}.`);
    if (!id) {
      while (used.has(`AC${next}`)) next += 1;
      id = `AC${next++}`;
    }
    if (used.has(id)) throw new Error(`O critério ${id} já existe na spec.`);
    used.add(id);
    return { id, description };
  });
  const block = [
    "",
    "## Retorno de revisão",
    "",
    ...normalized.map(
      ({ id, description }) =>
        `- [ ] **${id} — Correção de revisão**: ${description}`,
    ),
    "",
  ].join("\n");
  const nextSpec = `${current.trimEnd()}\n${block}`;
  const acceptance =
    acceptancePath && existsSync(acceptancePath)
      ? readFileSync(acceptancePath, "utf8")
      : null;
  const nextAcceptance =
    acceptance === null ? null : `${acceptance.trimEnd()}\n${block}`;

  // Keep the compact acceptance projection in lockstep with the canonical
  // spec.  This prevents CLI, web and MCP readers from observing a different
  // pending-AC set immediately after a reviewer requests rework.
  // ITEM-139: through the write gate, each file verified before its rename.
  const gate = writeGateFor(workspaceRoot);
  gate.check(specPath);
  if (acceptancePath && nextAcceptance !== null) gate.replaceFile(acceptancePath, nextAcceptance);
  gate.replaceFile(specPath, nextSpec);
  return normalized.map(({ id }) => id);
}

/**
 * The only supported rework route. It creates the work to be redone,
 * transfers ownership to the target agent and preserves the audit trail.
 * YAML-driven: reads rework config from flow definition.
 */
export async function requestReworkOperation(
  root: string,
  input: RequestReworkInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "request_rework" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim()) {
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Retrabalho exige identidade do actor.",
      input,
      subject,
    );
  }
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  if (!workflow || !item) {
    return rejected(
      workspaceRoot,
      before,
      "ITEM_NOT_FOUND",
      "Item não encontrado.",
      input,
      subject,
    );
  }
  // YAML-driven: read rework config from flow definition
  const activeFlowForRework = resolveActiveFlow(workspaceRoot).flow;
  const sourceStageDef = activeFlowForRework?.stages.find(
    (s) => s.id === item.stage,
  );
  if (!sourceStageDef?.rework) {
    return rejected(
      workspaceRoot,
      before,
      "REWORK_NOT_ALLOWED",
      `O estágio "${item.stage}" não possui configuração de retrabalho.`,
      input,
      subject,
    );
  }
  const resolvedReworkActor = resolveOperationActor(
    workspaceRoot,
    (input.actor ?? "").trim(),
    item,
    input.executorId,
  );
  // ITEM-104: the verified local human decides without a claim; an agent only
  // with the live claim, whatever the copy of the flow says about it.
  const isLocalHuman = isVerifiedLocalHuman(workspaceRoot, resolvedReworkActor);
  const isAllowedActor =
    isLocalHuman ||
    !sourceStageDef.rework.allowed_actors?.length ||
    sourceStageDef.rework.allowed_actors.includes(resolvedReworkActor);
  if (!isAllowedActor) {
    return rejected(
      workspaceRoot,
      before,
      "REWORK_ACTOR_REQUIRED",
      `O actor "${resolvedReworkActor}" não está autorizado a solicitar retrabalho neste estágio.`,
      input,
      subject,
    );
  }
  if (!isLocalHuman) {
    const lapsed =
      !item.claimExpiresAt ||
      !Number.isFinite(Date.parse(item.claimExpiresAt)) ||
      Date.now() >= Date.parse(item.claimExpiresAt);
    const ownsClaim =
      Boolean(item.claimedBy) &&
      item.claimedBy === resolvedReworkActor &&
      item.claimExecutorId === input.executorId;
    if (!ownsClaim || lapsed)
      return rejected(
        workspaceRoot,
        before,
        ownsClaim && lapsed ? "CLAIM_EXPIRED" : "CLAIM_REQUIRED",
        "O retrabalho exige o claim vigente do item, com actor, executor e lease válido.",
        input,
        subject,
      );
  }
  const mustCreateAcceptanceCriteria = sourceStageDef.rework.create_ac === true;
  if (mustCreateAcceptanceCriteria && input.acceptanceCriteria.length === 0)
    return rejected(
      workspaceRoot,
      before,
      "REWORK_ACCEPTANCE_REQUIRED",
      "A configuração de retrabalho exige ao menos um critério de aceitação.",
      input,
      subject,
    );
  // YAML-driven: read rework target from flow definition
  const reworkTargetStage = activeFlowForRework?.stages.find(
    (s) => s.id === sourceStageDef.rework!.target,
  );
  if (!reworkTargetStage || !item.spec) {
    return rejected(
      workspaceRoot,
      before,
      "REWORK_TARGET_UNAVAILABLE",
      "O fluxo não possui estágio de destino ou spec vinculada para registrar o retrabalho.",
      input,
      subject,
    );
  }
  // ITEM-69 (ADR D3): a rework never puts an item back in the `ready` queue;
  // it waits for a new commitment.
  const reworkCommitment = commitmentRefusal(reworkTargetStage, false, "retrabalho");
  if (reworkCommitment)
    return rejectedByPolicy(workspaceRoot, before, reworkCommitment, input, subject);
  const specPath = join(
    getLetraDir(workspaceRoot),
    "specs",
    item.spec,
    "spec.md",
  );
  if (!existsSync(specPath))
    return rejected(
      workspaceRoot,
      before,
      "ACTIVE_SPEC_REQUIRED",
      "A spec vinculada ao item não existe.",
      input,
      subject,
    );
  const acceptancePath = join(
    getLetraDir(workspaceRoot),
    "specs",
    item.spec,
    "acceptance.md",
  );
  let created: string[] = [];
  if (mustCreateAcceptanceCriteria) {
    try {
      created = appendReviewAcceptanceCriteria(
        workspaceRoot,
        specPath,
        acceptancePath,
        input.acceptanceCriteria,
      );
    } catch (error) {
      return rejected(
        workspaceRoot,
        before,
        "REWORK_AC_INVALID",
        error instanceof Error ? error.message : String(error),
        input,
        subject,
      );
    }
  }
  const now = new Date();
  const from = item.stage;
  // YAML-driven: use rework target stage and its first agent
  item.reworkHistory = [
    ...(item.reworkHistory ?? []),
    {
      from,
      to: reworkTargetStage.id,
      ...((sourceStageDef.rework as { kind?: string }).kind ? { kind: (sourceStageDef.rework as { kind?: string }).kind } : {}),
      reason: input.reason,
      actor: input.actor,
      at: now.toISOString(),
    },
  ].slice(-MAX_STORED_REWORKS);
  item.stage = reworkTargetStage.id;
  runClaimFreeEnterHooks(workspaceRoot, workflow, item, reworkTargetStage);
  const handoffTarget = reworkTargetStage.agents?.[0] ?? reworkTargetStage.id;
  item.handoff = {
    from: input.actor,
    to: handoffTarget,
    summary: `Retrabalho solicitado em ${sourceStageDef.name}: ${input.reason}`,
    evidence: created.map((id) => `spec:${item.spec}:${id}`),
    timestamp: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
  };
  item.claimedBy = undefined;
  item.claimedAt = undefined;
  item.claimExpiresAt = undefined;
  item.claimExecutorId = undefined;
  item.claimCapability = undefined;
  item.claimRevision = undefined;
  item.claimTtlMinutes = undefined;
  // A rework has a new owner and a new execution attempt. No runtime detail
  // from the reviewer may make the target agent look busy, stale or failed.
  item.activityStatus = undefined;
  item.activityStartedAt = undefined;
  item.lastHeartbeatAt = undefined;
  item.lastFailure = undefined;
  item.retryCount = undefined;
  workflow.updatedAt = now.toISOString();
  // appendReviewAcceptanceCriteria changes the spec projection before the
  // workflow write, so refresh the CAS token after that canonical spec edit.
  const expectedRevision = directionForOperation(workspaceRoot, input).revision;
  const writeResult = await writeWorkflow(workspaceRoot, {
    workflow,
    source: "flow-handoff",
    itemId: item.id,
    skipSitrep: true,
    skipLog: true,
    quiet: true,
    confineAdapterWrites: true,
    expectedRevision,
  });
  if (!writeResult.ok)
    return rejected(
      workspaceRoot,
      before,
      "REWORK_WRITE_FAILED",
      writeResult.error ?? "Falha ao persistir o retorno para retrabalho.",
      input,
      subject,
    );
  const after = directionForOperation(workspaceRoot, input);
  const entry = audit(workspaceRoot, "agent_transition_requested", before, {
    outcome: "accepted",
    reasonCode: "REWORK_REQUESTED",
    reason: input.reason,
    actor: input.actor,
    itemId: item.id,
    details: {
      from,
      to: reworkTargetStage.id,
      handoffTo: handoffTarget,
      createdAcceptanceCriteria: created,
      afterRevision: after.revision,
    },
  });
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "REWORK_REQUESTED",
      input.reason,
      after,
    ),
  );
}

/** A Run that can still be worked on or waited for; `completed` and `failed` are history. */
function isOpenRun(run: RunEntity): boolean {
  return (
    run.status === "running" ||
    run.status === "queued" ||
    run.status === "waiting-human"
  );
}

/**
 * ITEM-87: closes a Run because its item reached a final stage. `completed` is
 * the status that already exists for a finished Run; nothing is deleted. A Run
 * already advanced by the same operation (`alreadyRevised`) is not revised twice.
 */
function closeRunForFinalStage(
  run: RunEntity,
  nowIso: string,
  summary: string,
  options: { stageId?: string; alreadyRevised?: boolean } = {},
): RunEntity {
  return {
    ...run,
    status: "completed",
    lease: null,
    ...(options.stageId ? { workflowStageId: options.stageId } : {}),
    cycle: { ...run.cycle, endedAt: nowIso },
    revision: options.alreadyRevised ? run.revision : run.revision + 1,
    updatedAt: nowIso,
    result: {
      outcome: "succeeded",
      finishedAt: nowIso,
      summary,
      evidenceIds: run.evidence.map((evidence) => evidence.id),
    },
  };
}

/**
 * ITEM-87: closes every open Run of an item that was moved to a final stage by
 * a writer that does not own the Runs file (the forced transition). Returns the
 * Run ids closed.
 */
function closeOpenRunsOfItem(
  root: string,
  itemId: string,
  stageId: string,
  summary: string,
): string[] {
  const nowIso = new Date().toISOString();
  return operationalStore(root).apply({
    transactionId: `close-runs-${randomUUID()}`,
    decide: (current) => {
      const ids = new Set(
        current.runs
          .filter((run) => run.itemId === itemId && isOpenRun(run))
          .map((run) => run.id),
      );
      if (ids.size === 0) return { result: [] as string[] };
      return {
        result: [...ids],
        runs: current.runs.map((run) =>
          ids.has(run.id)
            ? closeRunForFinalStage(run, nowIso, summary, { stageId })
            : run,
        ),
      };
    },
  });
}

export interface CloseOrphanRunsInput {
  actor: string;
  reason: string;
  dryRun?: boolean;
}

export interface CloseOrphanRunsResult {
  outcome: "accepted" | "rejected";
  reasonCode: string;
  reason: string;
  dryRun: boolean;
  /** Runs actually closed by this call (always 0 on a dry run). */
  closed: number;
  auditId?: string;
  /** The Runs closed, or on a dry run the Runs that would be closed. */
  runs: Array<{
    runId: string;
    itemId: string;
    status: RunEntity["status"];
    runStageId?: string;
    itemStage: string;
  }>;
}

/**
 * ITEM-87: Runs that outlived their item. An orphan is an active Run (queued,
 * waiting for a human, or running without a lease) of an item already in a
 * final stage of its published definition. A running Run with a live lease is
 * somebody's work and is never an orphan; neither is a Run of an item still in
 * a work stage.
 */
function findOrphanRuns(root: string): RunEntity[] {
  const workflow = loadWorkflow(root);
  const finished = itemsInFinalStage(root, workflow);
  if (finished.size === 0) return [];
  const now = Date.now();
  return readExecutionRuns(root).runs.filter(
    (run) =>
      finished.has(run.itemId) &&
      isRunActiveForDirection(run, now) &&
      !(run.status === "running" && run.lease),
  );
}

/**
 * Idempotent cleanup of the Runs a finished item left behind (`letra operation
 * close-orphan-runs`). Only `status` (plus result and cycle end) changes and
 * the reason is recorded in the audit log; no Run is deleted.
 */
export function closeOrphanRunsOperation(
  root: string,
  input: CloseOrphanRunsInput,
): CloseOrphanRunsResult {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const dryRun = input.dryRun === true;
  const refuse = (reasonCode: string, reason: string): CloseOrphanRunsResult => ({
    outcome: "rejected",
    reasonCode,
    reason,
    dryRun,
    closed: 0,
    runs: [],
  });
  if (!input.actor?.trim())
    return refuse("ACTOR_REQUIRED", "A limpeza de Runs exige identidade do actor.");
  if (!input.reason?.trim())
    return refuse("REASON_REQUIRED", "A limpeza de Runs exige um motivo.");
  const workflow = loadWorkflow(workspaceRoot);
  const describe = (runs: RunEntity[]) =>
    runs.map((run) => ({
      runId: run.id,
      itemId: run.itemId,
      status: run.status,
      ...(run.workflowStageId ? { runStageId: run.workflowStageId } : {}),
      itemStage:
        workflow?.items.find((item) => item.id === run.itemId)?.stage ?? "",
    }));
  const orphans = findOrphanRuns(workspaceRoot);
  if (orphans.length === 0)
    return {
      outcome: "accepted",
      reasonCode: "NO_ORPHAN_RUNS",
      reason: "Nenhuma Run ativa pertence a item concluído.",
      dryRun,
      closed: 0,
      runs: [],
    };
  if (dryRun)
    return {
      outcome: "accepted",
      reasonCode: "ORPHAN_RUNS_DRY_RUN",
      reason: `${orphans.length} Run(s) seriam encerradas; nada foi alterado.`,
      dryRun,
      closed: 0,
      runs: describe(orphans),
    };
  const nowIso = new Date().toISOString();
  const orphanIds = new Set(orphans.map((run) => run.id));
  const entry = createLogEntry("decision", input.reason, {
    by: input.actor,
    details: {
      outcome: "accepted",
      reasonCode: "ORPHAN_RUNS_CLOSED",
      runIds: orphans.map((run) => run.id),
      itemIds: [...new Set(orphans.map((run) => run.itemId))],
    },
  });
  try {
    operationalStore(workspaceRoot).apply({
      transactionId: `close-orphan-runs-${randomUUID()}`,
      decide: (current) => {
        // The item may have been moved out of its final stage since the read.
        const now = findOrphanRuns(workspaceRoot)
          .map((run) => run.id)
          .sort()
          .join(",");
        if (now !== [...orphanIds].sort().join(","))
          throw new Error("ORPHAN_RUNS_CHANGED");
        return {
          result: undefined,
          runs: current.runs.map((run) =>
            orphanIds.has(run.id)
              ? closeRunForFinalStage(
                  run,
                  nowIso,
                  `Run closed: item ${run.itemId} is already in a final stage. ${input.reason.trim()}`,
                )
              : run,
          ),
          audit: [entry],
        };
      },
    });
  } catch (error) {
    return refuse(
      "ORPHAN_RUNS_WRITE_FAILED",
      error instanceof Error ? error.message : "Falha ao encerrar as Runs.",
    );
  }
  return {
    outcome: "accepted",
    reasonCode: "ORPHAN_RUNS_CLOSED",
    reason: `${orphans.length} Run(s) encerradas.`,
    dryRun,
    closed: orphans.length,
    auditId: entry.id,
    runs: describe(orphans),
  };
}

export async function decideGateOperation(
  root: string,
  input: GateDecisionInput,
): Promise<OperationResult> {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  // ITEM-69 (ADR D6 as confirmed on 29/11): the code no longer fixes the
  // signature of a gate decision; it interprets the decision's effective
  // policy. A `type: human` gate without a declaration means `presence:
  // required`, so the ITEM-10 signature still holds for published versions
  // that declare nothing; `presence: none` declared removes it.
  const decisionPolicy = effectiveGateDecisionPolicy(workspaceRoot, input);
  const decisionRefusal = policyRefusal(
    workspaceRoot,
    decisionPolicy,
    { actor: input.actor ?? "", onBehalfOf: input.onBehalfOf, proof: input.proof },
    {
      operation: "gate.decision",
      details: {
        itemId: input.itemId,
        decision: input.decision,
        expectedRevision: input.expectedRevision,
        reason: input.reason,
      },
    },
    { legacySignedRefusal: true },
  );
  if (decisionRefusal)
    return rejectedByPolicy(
      workspaceRoot,
      directionForOperation(workspaceRoot, input),
      decisionRefusal,
      input,
      { itemId: input.itemId, operation: "gate_decision" },
    );
  const replay = replayIdempotent(workspaceRoot, input);
  if (replay) return replay;
  const before = directionForOperation(workspaceRoot, input);
  const subject = { itemId: input.itemId, operation: "gate_decision" };
  const stale = checkRevision(workspaceRoot, before, input, subject);
  if (stale) return stale;
  if (!input.actor?.trim())
    return rejected(
      workspaceRoot,
      before,
      "ACTOR_REQUIRED",
      "Decisão de gate exige identidade humana.",
      input,
      subject,
    );
  const workflow = loadWorkflow(workspaceRoot);
  const item = workflow?.items.find(
    (candidate) => candidate.id === input.itemId,
  );
  const flow = resolveActiveFlow(
    workspaceRoot,
    item
      ? { itemId: item.id, workflowVersionId: item.workflowVersionId }
      : undefined,
  ).flow;
  const gate = flow?.stages.find((stage) => stage.id === item?.stage)?.gate;
  if (
    !workflow ||
    !item ||
    !flow ||
    !gate ||
    gate.type !== "human" ||
    !gate.blocking
  )
    return rejected(
      workspaceRoot,
      before,
      "GATE_NOT_WAITING",
      "Item não está aguardando gate humano bloqueante.",
      input,
      subject,
    );
  const targetRule = gate.decisions?.[input.decision];
  const targetStageId = targetRule
    ? resolveDecisionTargetStage(flow.stages, item.stage, targetRule)
    : null;
  if (!targetStageId)
    return rejected(
      workspaceRoot,
      before,
      "INVALID_GATE_DECISION",
      "Decisão não possui destino válido no harness.",
      input,
      subject,
    );
  const targetStage = flow.stages.find((stage) => stage.id === targetStageId);
  const decisionCommitment = gate.decisionRules?.[input.decision]?.commitment === true;
  const commitment = commitmentRefusal(targetStage, decisionCommitment, `a decisão ${input.decision} sem commitment`);
  if (commitment)
    return rejectedByPolicy(workspaceRoot, before, commitment, input, subject);
  const targetActor = targetStage?.roles[0]?.id;
  const sourceStage = item.stage;
  // ITEM-141 AC12: the item as read, so the transaction applies only what the decision changes.
  const originalItem = structuredClone(item);
  item.stage = targetStageId;
  runClaimFreeEnterHooks(workspaceRoot, workflow, item, targetStage);
  item.handoff = targetActor
    ? {
        from: input.actor,
        to: targetActor,
        summary: `Gate ${gate.name}: ${input.decision}`,
        evidence: [`gate:${gate.id}:${input.decision}`],
        timestamp: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      }
    : undefined;
  item.claimedBy = undefined;
  item.claimedAt = undefined;
  item.claimExpiresAt = undefined;
  item.claimExecutorId = undefined;
  item.claimCapability = undefined;
  item.claimRevision = undefined;
  item.claimTtlMinutes = undefined;
  workflow.updatedAt = new Date().toISOString();
  const nowIso = new Date().toISOString();
  const runsStore = readExecutionRuns(workspaceRoot);
  const waitingRuns = runsStore.runs.filter(
    (run) => run.itemId === item.id && run.status === "waiting-human",
  );
  if (waitingRuns.length > 1)
    return rejected(
      workspaceRoot,
      before,
      "RUN_SELECTION_REQUIRED",
      "Mais de uma Run aguarda este gate humano; selecione uma Run antes de retomar.",
      input,
      subject,
    );
  const waitingRun = waitingRuns[0];
  let nextRun: RunEntity | undefined;
  if (waitingRun) {
    if (
      waitingRun.workflowVersionId !== item.workflowVersionId ||
      waitingRun.workflowStageId !== sourceStage
    )
      return rejected(
        workspaceRoot,
        before,
        "RUN_BINDING_MISMATCH",
        "A Run em espera não corresponde à versão e ao estágio do gate.",
        input,
        subject,
      );
    if (input.decision === "approve") {
      nextRun = {
        ...waitingRun,
        authorization: {
          kind: "handoff",
          actorId: targetActor ?? input.actor,
          referenceId: `gate:${gate.id}:${input.itemId}:${nowIso}`,
          grantedAt: nowIso,
          revision: before.revision,
        },
        workflowStageId: targetStageId,
        cycle: { ...waitingRun.cycle, endedAt: nowIso },
        lease: null,
        revision: waitingRun.revision + 1,
        updatedAt: nowIso,
        status: "queued",
        gateDecisions: [
          ...waitingRun.gateDecisions,
          {
            id: `decision-${randomUUID()}`,
            itemId: item.id,
            gateId: gate.id,
            decision: input.decision,
            decidedBy: input.actor,
            decidedAt: nowIso,
          },
        ],
      };
    } else {
      nextRun = {
        ...waitingRun,
        revision: waitingRun.revision + 1,
        updatedAt: nowIso,
        status: "failed",
        result: {
          outcome: "failed",
          finishedAt: nowIso,
          summary: `Gate ${gate.name}: ${input.decision}`,
          evidenceIds: [`gate:${gate.id}:${input.decision}`],
        },
        gateDecisions: [
          ...waitingRun.gateDecisions,
          {
            id: `decision-${randomUUID()}`,
            itemId: item.id,
            gateId: gate.id,
            decision: input.decision,
            decidedBy: input.actor,
            decidedAt: nowIso,
          },
        ],
      };
    }
  }
  workflow.updatedAt = nowIso;
  // ITEM-87: an approval that lands on a final stage (zone `done` of the
  // published definition) ends the item's Runs in this same commit.
  const closedRuns = new Map<string, RunEntity>();
  if (input.decision === "approve" && isFinalStage(flow, targetStageId)) {
    const summary = `Gate ${gate.name}: ${input.decision}; item ${item.id} reached the final stage ${targetStageId}.`;
    for (const run of runsStore.runs) {
      if (run.itemId !== item.id || !isOpenRun(run)) continue;
      closedRuns.set(
        run.id,
        run.id === nextRun?.id
          ? closeRunForFinalStage(nextRun, nowIso, summary, {
              stageId: targetStageId,
              alreadyRevised: true,
            })
          : closeRunForFinalStage(run, nowIso, summary, {
              stageId: targetStageId,
            }),
      );
    }
    if (nextRun && closedRuns.has(nextRun.id))
      nextRun = closedRuns.get(nextRun.id);
  }
  const entry = createLogEntry("decision", input.reason, {
    by: input.actor,
    itemId: item.id,
    details: {
      outcome: "accepted",
      reasonCode: "GATE_DECISION_RECORDED",
      gateId: gate.id,
      decision: input.decision,
      from: sourceStage,
      to: targetStageId,
      runId: nextRun?.id,
      ...(closedRuns.size > 0 ? { closedRunIds: [...closedRuns.keys()] } : {}),
      ...(decisionCommitment ? { commitment: true } : {}),
      ...delegationDetails(workspaceRoot, input, decisionPolicy),
    },
  });
  // ITEM-88: a baseline captured by an entry hook commits with the item that references it.
  const stagedDocuments = stagedSnapshotWrites(workflow);
  try {
    operationalStore(workspaceRoot).apply({
      transactionId: `gate-${randomUUID()}`,
      decide: (current) => {
        if (
          before.revision !==
          directionForOperation(workspaceRoot, input).revision
        )
          throw new Error("DIRECTION_STALE");
        return {
          result: undefined,
          workflow: workflowWithOperationItem(current.workflow, originalItem, item, nowIso),
          ...(stagedDocuments && stagedDocuments.size > 0
            ? { documents: Object.fromEntries(stagedDocuments) }
            : {}),
          ...(nextRun || closedRuns.size > 0
            ? {
                runs: current.runs.map(
                  (run) =>
                    closedRuns.get(run.id) ??
                    (run.id === nextRun?.id ? nextRun : run),
                ),
              }
            : {}),
          audit: [entry],
        };
      },
    });
    clearStagedSnapshotWrites(workflow);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha ao persistir decisão.";
    return rejected(
      workspaceRoot,
      before,
      operationItemConflictCode(message) ?? "GATE_DECISION_WRITE_FAILED",
      message,
      input,
      subject,
    );
  }
  const after = directionForOperation(workspaceRoot, input);
  return rememberIdempotent(
    workspaceRoot,
    input,
    result(
      before,
      entry.id,
      "accepted",
      "GATE_DECISION_RECORDED",
      input.reason,
      after,
    ),
  );
}

/** Explicitly migrate one Run to a validated, already-published workflow version. */
export function migrateRunWorkflowOperation(
  root: string,
  input: MigrateRunWorkflowInput,
): OperationResult {
  const workspaceRoot = createWorkspaceBoundary(resolve(root)).root;
  const workspaceId =
    resolveDataDir(workspaceRoot) ?? getLetraDir(workspaceRoot);
  const run = readExecutionRuns(workspaceRoot).runs.find(
    (entry) => entry.id === input.runId,
  );
  let initial: AgentDirectionSnapshot;
  try {
    initial = resolveOperationDirection(workspaceRoot, { runId: input.runId });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("WORKFLOW_VERSION_NOT_FOUND:")
    ) {
      const workflow = loadWorkflow(workspaceRoot);
      const item =
        workflow?.items.find((candidate) => candidate.id === run?.itemId) ??
        null;
      initial = createAgentDirectionSnapshot({
        workspaceRoot,
        workflow,
        flow: null,
        specContent: null,
        currentItemId: item?.id ?? null,
      });
    } else {
      throw error;
    }
  }
  const subject = { operation: "run_workflow_migration" };
  const signedDetails = {
    runId: input.runId,
    toWorkflowVersionId: input.toWorkflowVersionId,
    toStageId: input.toStageId,
    expectedRunRevision: input.expectedRunRevision,
    expectedDirectionRevision: input.expectedRevision,
    reason: input.reason,
  };
  try {
    assertOperationLevel(workspaceRoot, input.actor ?? "", "signed", {
      operation: "run.workflow.migrate",
      details: signedDetails,
      proof: input.proof,
    });
  } catch (error) {
    return rejected(
      workspaceRoot,
      initial,
      "SIGNED_OPERATION_REQUIRED",
      error instanceof Error ? error.message : String(error),
      input,
      subject,
    );
  }
  const stale = checkRevision(workspaceRoot, initial, input, subject);
  if (stale) return stale;
  if (!input.reason.trim())
    return rejected(
      workspaceRoot,
      initial,
      "MIGRATION_REASON_REQUIRED",
      "Migração de workflow exige motivo.",
      input,
      subject,
    );
  const current = readExecutionRuns(workspaceRoot).runs.find(
    (run) => run.id === input.runId,
  );
  if (!current)
    return rejected(
      workspaceRoot,
      initial,
      "RUN_NOT_FOUND",
      `Run não encontrada: ${input.runId}`,
      input,
      subject,
    );
  if (current.workspaceId !== workspaceId)
    return rejected(
      workspaceRoot,
      initial,
      "RUN_WORKSPACE_MISMATCH",
      "A Run pertence a outro workspace.",
      input,
      subject,
    );
  if (current.revision !== input.expectedRunRevision)
    return rejected(
      workspaceRoot,
      initial,
      "RUN_REVISION_CONFLICT",
      `Revisão atual da Run é ${current.revision}.`,
      input,
      subject,
    );
  if (current.workflowVersionId === input.toWorkflowVersionId)
    return rejected(
      workspaceRoot,
      initial,
      "WORKFLOW_VERSION_UNCHANGED",
      "A Run já está vinculada a esta versão.",
      input,
      subject,
    );
  try {
    const store = readExecutionRuns(workspaceRoot);
    const currentVersion = store.runs.find(
      (run) => run.id === input.runId,
    )?.workflowVersionId;
    if (!currentVersion)
      return rejected(
        workspaceRoot,
        initial,
        "RUN_NOT_FOUND",
        `Run não encontrada: ${input.runId}`,
        input,
        subject,
      );
    const source = findWorkflowVersionById(workspaceRoot, currentVersion);
    const target = findWorkflowVersionById(
      workspaceRoot,
      input.toWorkflowVersionId,
    );
    if (!source || !target || target.status !== "published")
      return rejected(
        workspaceRoot,
        initial,
        "WORKFLOW_VERSION_NOT_PUBLISHED",
        "A versão destino precisa existir e estar publicada.",
        input,
        subject,
      );
    if (source.workflowId !== target.workflowId)
      return rejected(
        workspaceRoot,
        initial,
        "WORKFLOW_DEFINITION_MISMATCH",
        "Migração entre definições de workflow diferentes não é suportada.",
        input,
        subject,
      );
    const validation = validateWorkflowContent(target.content);
    if (!validation.valid)
      return rejected(
        workspaceRoot,
        initial,
        "WORKFLOW_VERSION_INVALID",
        JSON.stringify(validation.errors),
        input,
        subject,
      );
    const targetStage = target.content.stages.find(
      (stage) => stage.id === input.toStageId,
    );
    if (!targetStage)
      return rejected(
        workspaceRoot,
        initial,
        "WORKFLOW_STAGE_NOT_FOUND",
        `Estágio não existe na versão destino: ${input.toStageId}`,
        input,
        subject,
      );
    const sourceStageId = current.workflowStageId ?? "";
    const migratedAt = new Date().toISOString();
    const nextRunRevision = current.revision + 1;
    const nextDirectionRevision = `sha256:${createHash("sha256")
      .update(
        JSON.stringify({
          runId: current.id,
          itemId: current.itemId,
          workflowVersionId: target.id,
          stageId: input.toStageId,
          revision: nextRunRevision,
        }),
      )
      .digest("hex")}`;
    const nextRun = updateExecutionRun(
      workspaceRoot,
      current.id,
      input.expectedRunRevision,
      (run) => ({
        ...run,
        workflowVersionId: target.id,
        workflowStageId: input.toStageId,
        directionRevision: nextDirectionRevision,
        revision: nextRunRevision,
        updatedAt: migratedAt,
        workflowMigrationHistory: [
          ...(run.workflowMigrationHistory ?? []),
          {
            fromWorkflowVersionId: run.workflowVersionId,
            toWorkflowVersionId: target.id,
            fromStageId: sourceStageId,
            toStageId: input.toStageId,
            actorId: input.actor!,
            reason: input.reason.trim(),
            migratedAt,
            revision: run.revision + 1,
          },
        ],
      }),
    );
    const after = initial;
    const entry = audit(workspaceRoot, "agent_execution_event", initial, {
      outcome: "accepted",
      reasonCode: "RUN_WORKFLOW_MIGRATED",
      reason: input.reason,
      actor: input.actor,
      itemId: nextRun.itemId,
      details: {
        runId: nextRun.id,
        fromWorkflowVersionId: current.workflowVersionId,
        toWorkflowVersionId: target.id,
        fromStageId: sourceStageId,
        toStageId: input.toStageId,
        previousRunRevision: current.revision,
        runRevision: nextRun.revision,
      },
    });
    return result(
      initial,
      entry.id,
      "accepted",
      "RUN_WORKFLOW_MIGRATED",
      input.reason,
      after,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.startsWith("RUN_REVISION_CONFLICT")
      ? "RUN_REVISION_CONFLICT"
      : message.startsWith("WORKFLOW_VERSION_NOT_FOUND")
        ? "WORKFLOW_VERSION_NOT_FOUND"
        : "RUN_WORKFLOW_MIGRATION_FAILED";
    return rejected(workspaceRoot, initial, code, message, input, subject);
  }
}

function findWorkflowVersionById(root: string, versionId: string) {
  for (const definition of listWorkflowDefinitions(root)) {
    for (const version of listWorkflowVersions(root, definition.id)) {
      if (version.id === versionId) return version;
    }
  }
  return null;
}
