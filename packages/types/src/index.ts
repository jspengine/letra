/** Versioned identity of the agent/tool making a protocol request. */
export interface ExternalProtocolActor {
	agentId: string;
	displayName: string;
	toolId: string;
	toolVersion: string;
}

/** Capabilities an external executor advertises to the Letra control plane. */
export type ExternalProtocolCapability = string;

/** Stable workspace reference carried by protocol messages. */
export interface ExternalProtocolWorkspaceRef {
	workspaceId: string;
	workspaceRoot: string;
}

/** Versioned description of an external executor and its transport. */
export interface ExternalProtocolExecutor {
	id: string;
	capabilities: ExternalProtocolCapability[];
	status: "online" | "offline" | "busy";
	transport: "cli" | "mcp" | "webhook" | "file";
	maxExecutionTime?: number;
}

/** Common envelope for requests made against the external executor protocol. */
export interface ExternalProtocolContext {
	schemaVersion: "1";
	workspace: ExternalProtocolWorkspaceRef;
	actor: ExternalProtocolActor;
	executor: ExternalProtocolExecutor;
	revision: string;
	timestamp: string;
}

export type ExternalProtocolEventStatus = "started" | "heartbeat" | "succeeded" | "failed";

export interface ExternalProtocolEvent {
	schemaVersion: "1";
	status: ExternalProtocolEventStatus;
	itemId: string;
	actor: ExternalProtocolActor;
	executorId: string;
	revision: string;
	timestamp: string;
	message?: string;
	metadata?: Record<string, unknown>;
}

export interface ExternalProtocolEvidence {
	kind: "diff" | "file" | "command" | "test" | "artifact";
	value: string;
	sha256?: string;
	exitCode?: number;
	observedAt: string;
	source: string;
}

export interface ExternalProtocolFailure extends ExternalProtocolEvent {
	status: "failed";
	recovery: "retry" | "release" | "handoff" | "human";
	errorCode: string;
}

export type AgentAvatar = { type: "emoji" | "initials" | "image"; value: string };
export interface AgentSkill {
	id: string;
	label: string;
	level: "beginner" | "intermediate" | "advanced" | "expert";
	category?: string;
}
export interface AgentIdentity {
	id: string;
	displayName: string;
	role: string;
	/** Canonical role references; `role` remains for backward compatibility. */
	roleIds?: string[];
	bio?: string;
	avatar: AgentAvatar;
	color: string;
	skills: AgentSkill[];
	status: "online" | "offline" | "busy";
	stageBindings: string[];
	adapterHints?: Record<string, string>;
}

/**
 * Versioned operational link between the visual persona, a harness role and
 * the executor that is allowed to carry work for that persona.  The binding
 * deliberately lives beside the identity registry: identity is descriptive;
 * a binding is an enforceable runtime contract.
 */
export interface AgentRuntimeBinding {
	version: "1";
	id: string;
	identityId: string;
	roleId: string;
	executorId: string;
	capabilities: string[];
	stageIds: string[];
	availability: "online-required";
	harnessVersion: string;
	promptTemplate?: string;
}
export interface AgentRegistry {
	version: "1";
	updatedAt: string;
	agents: AgentIdentity[];
	runtimeBindings?: AgentRuntimeBinding[];
}

/**
 * Zone of a stage (ADR fila-priorizada-e-primitivas-de-fluxo, D1): what the
 * engine does with it and where it is shown. `preparation` is decision work,
 * `ready` is the committed queue production pulls from, `flow` is production
 * and `done` is terminal.
 */
export type StageZone = "preparation" | "ready" | "flow" | "done";
export const STAGE_ZONES: readonly StageZone[] = ["preparation", "ready", "flow", "done"];
/** Older values still accepted on read: `todo` is `preparation`, `doing` is `flow`. */
export type LegacyStageZone = "todo" | "doing";
export const LEGACY_STAGE_ZONES: Readonly<Record<LegacyStageZone, StageZone>> = { todo: "preparation", doing: "flow" };

/** Reads a declared zone, old or new, as one of the four zones; anything else is undefined. */
export function normalizeStageZone(value: unknown): StageZone | undefined {
	if (typeof value !== "string") return undefined;
	if ((STAGE_ZONES as readonly string[]).includes(value)) return value as StageZone;
	return LEGACY_STAGE_ZONES[value as LegacyStageZone];
}

/** Who may perform an action (ADR fila-priorizada, D6). */
export type PolicyActor = "human" | "agent";
export const POLICY_ACTORS: readonly PolicyActor[] = ["human", "agent"];
/** `on-request`: the agent acts as a delegate of a human, recorded as `onBehalfOf`. */
export type PolicyAgentMode = "on-request" | "autonomous";
export const POLICY_AGENT_MODES: readonly PolicyAgentMode[] = ["on-request", "autonomous"];
/** `required`: the operation carries a signed proof of a human present. */
export type PolicyPresence = "none" | "required";
export const POLICY_PRESENCES: readonly PolicyPresence[] = ["none", "required"];

/** Policy declared on a stage action, a transition or a gate decision. Every field is optional. */
export interface ActionPolicy {
	actors?: PolicyActor[];
	agent?: PolicyAgentMode;
	presence?: PolicyPresence;
}

/** Actions a stage may declare a policy for (`actions.<name>`). */
export type StageActionName = "create" | "update" | "delete" | "activate" | "reorder";
export const STAGE_ACTION_NAMES: readonly StageActionName[] = ["create", "update", "delete", "activate", "reorder"];

export interface Stage {
	id: string;
	name: string;
	order: number;
	zone?: StageZone | LegacyStageZone;
	allow?: string[];
	validate?: string[];
	color?: string;
	phases?: {
		initialState: string;
		states: Record<string, { id: string; label: string; description: string }>;
	};
}

export interface Task {
	id: string;
	description: string;
	done: boolean;
}

/** Evidence emitted by the canonical validation operation for a work item. */
export interface ValidationEvidence {
	schemaVersion: "1";
	outcome: "accepted" | "rejected";
	validatedAt: string;
	expiresAt: string;
	/** ITEM-103: who validated (the claim holder, or the human) and with which executor. */
	validatedBy?: string;
	executorId?: string;
	summary: {
		passed: number;
		failed: number;
		warnings: number;
	};
}

export interface Item {
	id: string;
	description: string;
	stage: string;
	createdAt: string;
	source?: "github" | "linear";
	sourceUrl?: string;
	spec?: string;
	tasks?: Task[];
	claimedBy?: string;
	claimedAt?: string;
	claimExecutorId?: string;
	claimCapability?: string;
	claimRevision?: string;
	claimExpiresAt?: string;
	claimTtlMinutes?: number;
	activityStatus?: ExternalProtocolEventStatus;
	activityStartedAt?: string;
	lastHeartbeatAt?: string;
	lastFailure?: { code: string; message: string; recovery: string; at: string };
	validation?: ValidationEvidence;
	/** ITEM-172: by gate id. */
	gateChecks?: Record<string, GateCheckRecord>;
	currentPhase?: string;
	repetitionState?: Record<string, { count: number; firstTraversalAt: string }>;
	handoff?: {
		from: string;
		to: string;
		summary: string;
		evidence: string[];
		timestamp: string;
		expiresAt: string;
		executorId?: string;
		targetExecutorId?: string;
		targetIdentityId?: string;
	};
}

export interface SpecLink {
	path: string;
	aliases?: string[];
}

export interface WebhookConfig {
	id: string;
	url: string;
	events: string[];
	label?: string;
	lastStatus?: "ok" | "error";
	lastSentAt?: string;
}

export interface WorkflowLocation {
	id: string;
	path: string;
	label: string;
	adapters: string[];
}

export interface Workflow {
	version: string;
	name: string;
	description?: string;
	language?: string;
	template?: string;
	harnessVersion?: string;
	specLinks?: Record<string, SpecLink>;
	createdAt: string;
	updatedAt: string;
	stages: Stage[];
	items: Item[];
	tools: string[];
	/** ITEM-105: the executor of the first AI tool chosen at init; a stage that declares none prefers this one. */
	preferredExecutor?: string;
	webhooks?: WebhookConfig[];
	locations?: WorkflowLocation[];
}

export type AdapterLiveContextMode = "none" | "cli" | "mcp";
export type AdapterRefreshMode = "session-start" | "on-demand";
export type AdapterArtifactFormat = "at" | "text" | "toml" | "json" | "skill";
export type AdapterArtifactKind = "instructions" | "config" | "skill";

export interface AdapterCapabilityProfile {
	instructions: boolean;
	nestedInstructions: boolean;
	skills: boolean;
	mcp: boolean;
	hooks: boolean;
	liveContext: AdapterLiveContextMode;
	refreshMode: AdapterRefreshMode;
}

export interface AdapterArtifactContract {
	id: string;
	path: string;
	format: AdapterArtifactFormat;
	kind: AdapterArtifactKind;
	consumers: readonly string[];
	ownership: "letra-owned" | "managed-section";
}

export interface AdapterContract {
	id: string;
	displayName: string;
	capabilities: AdapterCapabilityProfile;
	artifactIds: readonly string[];
	detectionPaths: readonly string[];
	fallbackTransport: "cli-json";
}

export interface AgentDirectionWarning {
	code: string;
	message: string;
}

export interface GovernanceReference {
	path: string;
	version: string;
	available: boolean;
	source: string;
}

export interface AgentDirectionCommand {
	id: string;
	command: string;
	label: string;
	mutates: boolean;
}

export interface AgentDirectionAction {
	id: string;
	label: string;
	reason: string;
}

export interface AgentDirectionSnapshot {
	schemaVersion: "1";
	revision: string;
	generatedAt: string;
	run?: {
		id: string;
		itemId: string;
		executorId: string;
		workflowVersionId: string;
		status: "queued" | "running" | "failed" | "completed" | "waiting-human";
	};
	assignment?: {
		status: "assigned" | "unassigned" | "selection-required";
		runId?: string;
		candidateRunIds?: string[];
	};
	source: {
		harnessVersion: string | null;
		flowId: string | null;
		workspaceRoot: string;
		workspaceDir?: string;
		locationPath?: string;
		resolutionMode?: "none" | "env" | "flag" | "suggested" | "selected";
		workflowVersionId?: string | null;
		workflowVersionNumber?: number | null;
	};
	mode: "active" | "degraded" | "unconfigured";
	item: {
		id: string;
		description: string;
		stage: string;
		spec: string | null;
		workflowVersionId?: string | null;
		workflowVersionNumber?: number | null;
		claimedBy?: string | null;
		claimedAt?: string | null;
		claimExpiresAt?: string | null;
		claimExecutorId?: string | null;
		claimCapability?: string | null;
		claimRevision?: string | null;
		claimTtlMinutes?: number | null;
		activityStatus?: ExternalProtocolEventStatus | null;
		activityStartedAt?: string | null;
		lastHeartbeatAt?: string | null;
		lastFailure?: { code: string; message: string; recovery: string; at: string } | null;
		/** ITEM-78: the spec's Outcome section, up to 400 characters. Absent without a linked spec. */
		outcome?: string;
		/** ITEM-78: workspace-relative paths of the item's spec files. Absent without a linked spec. */
		links?: { spec?: string; acceptance?: string };
		/** ITEM-78: the item's last three reworks (oldest first). Absent when the item never went through rework. */
		rework?: Array<{ from: string; to: string; kind?: string; reason: string; at: string }>;
		validation?: ValidationEvidence | null;
		/** ITEM-172: absent while no gate command ran for the item. */
		gateChecks?: Array<{ gateId: string; outcome: "passed" | "failed"; commit: string; finishedAt: string }>;
	} | null;
	roleIds: string[];
	allowedStageIds: string[];
	objective: string | null;
	pendingAC: {
		id: string;
		description: string;
	} | null;
	commands: AgentDirectionCommand[];
	/**
	 * ITEM-45: the principal next step of the item, a command that runs as it is
	 * (actor, executor, capability and this direction's own revision). Absent
	 * when Letra does not know the right command or the step is not a command
	 * (nothing to do, a human decision, the agent's own work). Plain top-level
	 * field, so a lean projection of the direction keeps it.
	 */
	nextCommand?: string;
	/**
	 * `command` is the real CLI command when it differs from the operation id
	 * (e.g. security_review → `letra security review`); `humanRequired` marks
	 * operations only a human may perform (spec recusas-que-ensinam AC5).
	 */
	operations?: Array<{ id: string; description?: string; requiredCapability?: string; requiresClaim: boolean; allowedInStages: string[]; allowedActors: string[]; command?: string; humanRequired?: boolean }>;
	gates?: Array<{ id: string; name: string; type: "human" | "automated" | "external"; blocking: boolean; policyRef?: string; checkType?: ResolvedGateCheckType }>;
	references?: Array<{ id: string; path: string; reason: string; sha256: string | null; available: boolean }>;
	prohibitions: string[];
	requiredEvidence: string[];
	nextActions: AgentDirectionAction[];
	warnings: AgentDirectionWarning[];
	governanceReferences?: GovernanceReference[];
	constitutionVersion?: string;
}

export interface ResolvedSpec {
	id: string;
	content: string;
}

export * from "./orchestration-domain.js";

export type GateDecision = "approve" | "request-changes" | "reject";

/** A gate decision declared as an object: its target, whether it is the commitment, and its policy. */
export interface ResolvedGateDecisionRule {
	target: string;
	commitment?: boolean;
	policy?: ActionPolicy;
}

export interface ResolvedFlowGate {
	id: string;
	name: string;
	type: "human" | "automated" | "external";
	blocking: boolean;
	policyRef?: string;
	description: string;
	/** Target of each decision (the string form, or `target` of the object form). */
	decisions?: Partial<Record<GateDecision, string>>;
	/** Decisions declared as objects in the published version, with `commitment` and `policy`. */
	decisionRules?: Partial<Record<GateDecision, ResolvedGateDecisionRule>>;
	preCheck?: ResolvedGateCheckType;
	checkType?: ResolvedGateCheckType;
	/** ITEM-172: only with `checkType: "commands"`; empty when the declaration is invalid. */
	commands?: ResolvedGateCommand[];
}

export type ResolvedGateCheckType = "validation" | "security-scoped" | "spec-linked" | "acceptance-complete" | "commands";

/** ITEM-172: a command a gate declares; the program and its arguments, never a shell line. */
export interface ResolvedGateCommand {
	id: string;
	run: string[];
	timeoutSeconds: number;
}

/** ITEM-172: how one declared command ended. */
export interface GateCheckCommandResult {
	id: string;
	/** Null when it did not finish; `failure` says why. */
	exitCode: number | null;
	failure?: "timeout" | "unavailable" | "signal";
	durationMs: number;
	/** End of the output, limited, without secrets or machine paths. */
	outputTail: string;
}

/** ITEM-172: what Letra ran for a gate, on the item. One per gate, replaced by each finished run. */
export interface GateCheckRecord {
	schemaVersion: "1";
	gateId: string;
	workflowVersionId: string;
	commit: string;
	/** Null on a detached HEAD. */
	branch: string | null;
	root: string;
	executorId: string;
	startedAt: string;
	finishedAt: string;
	outcome: "passed" | "failed";
	commands: GateCheckCommandResult[];
}

export interface ResolvedFlowOperation {
	requiredCapability?: string;
	requiresClaim?: boolean;
	allowedInStages: string[];
	allowedActors: string[];
	actorPrefix?: string;
	description?: string;
}

export interface ResolvedStageHook {
	action: string;
	auto: boolean;
	requiresClaim: boolean;
	params?: Record<string, unknown>;
}

export interface ResolvedFlowRole {
	id: string;
	label: string;
	description: string;
	allowedStages: string[];
	capabilities: string[];
}

export type FlowActivityKind = "design" | "implement" | "review" | "diagnose" | "gate";

export interface FlowActivityReferenceHint {
	path: string;
	reason: string;
}

export interface FlowActivityActionHint {
	label: string;
	description: string;
}

export interface FlowActivityCommandHint {
	command: string;
	label: string;
	description?: string;
}

export interface FlowActivityHint {
	objective?: string;
	mustRead?: FlowActivityReferenceHint[];
	mustNotDo?: string[];
	nextActions?: FlowActivityActionHint[];
	commands?: FlowActivityCommandHint[];
}

export interface FlowReviewExpectation extends FlowActivityHint {
	label?: string;
	emphasis?: string;
	riskFocus?: string;
	evidencePrompt?: string;
	signalCode?: string;
}

export interface FlowGateExpectation extends FlowActivityHint {
	label?: string;
	evidence?: string;
	decision?: string;
	signalCode?: string;
}

export interface ResolvedFlowActivity {
	design?: FlowActivityHint;
	implement?: FlowActivityHint;
	review?: FlowReviewExpectation;
	diagnose?: FlowActivityHint;
	gate?: FlowGateExpectation;
}

export type ResolvedFlowPhaseAction =
	| { type: "agent-prompt"; prompt: string }
	| { type: "command"; cmd: string }
	| { type: "generate-report"; template: string }
	| { type: "notify-human"; message: string }
	| { type: "wait-human"; gate: string };

export interface ResolvedFlowPhaseTransition {
	target: string;
	gate: ResolvedFlowGate | null;
	gateRef?: string;
	auto?: boolean;
}

export interface ResolvedFlowPhase {
	id: string;
	label: string;
	description: string;
	actions?: ResolvedFlowPhaseAction[];
	transitions?: ResolvedFlowPhaseTransition[];
	harness?: {
		instructions?: string;
		tools?: string[];
		checks?: string[];
		activity?: ResolvedFlowActivity;
		review?: FlowReviewExpectation;
		gate?: FlowGateExpectation;
	};
}

export interface ResolvedStagePhases {
	initialState: string;
	states: Record<string, ResolvedFlowPhase>;
}

export type FlowDefinitionWarningCode =
	| "HARNESS_UNAVAILABLE"
	| "TEMPLATE_NOT_FOUND"
	| "GATE_NOT_FOUND"
	| "ROLE_NOT_FOUND"
	| "INSTANCE_STAGE_NOT_IN_TEMPLATE"
	| "TEMPLATE_STAGE_NOT_IN_INSTANCE"
	| "CONSTITUTION_MISSING"
	| "HOOK_OPERATION_NOT_DECLARED"
	| "REWORK_OPERATION_NOT_DECLARED"
	| "AUTO_TRANSITION_GATE_NOT_DECLARED"
	| "RUN_ITEM_STAGE_DIVERGED";

export interface FlowDefinitionWarning {
	code: FlowDefinitionWarningCode;
	message: string;
	artifactRef?: string;
}

/**
 * Who may act inside a stage (ADR workflow-como-fonte-unica-de-politica).
 * `any` (default): humans and agents alike, within roles and capabilities.
 * `human-only`: only a verified local human identity. The gate still governs
 * only how the stage is left.
 */
export type StageActors = "any" | "human-only";
export const STAGE_ACTORS: readonly StageActors[] = ["any", "human-only"];

/** ITEM-71: how `next_work` orders the eligible items of a stage. `rank` is the default. */
export const PULL_ORDERS = ["rank", "fifo", "downstream-first"] as const;
export type PullOrder = (typeof PULL_ORDERS)[number];

/** ITEM-71: the `ready` stage a stage pulls from, and the order it pulls in. */
export interface StagePull {
	from: string;
	order?: PullOrder;
}

export interface ResolvedFlowStage {
	id: string;
	name: string;
	order: number;
	zone?: StageZone;
	/** ITEM-71: limit of items in the stage; absent means no limit. */
	wip?: number;
	/** ITEM-71: the ready stage this one pulls from. */
	pull?: StagePull;
	description?: string;
	/** Absent means `any`. */
	actors?: StageActors;
	/** Policy of each stage action; an undeclared action follows `actors`. */
	actions?: Partial<Record<StageActionName, ActionPolicy>>;
	roleIds: string[];
	roles: ResolvedFlowRole[];
	/** @deprecated Use roleIds and roles. */
	agents: string[];
	gate: ResolvedFlowGate | null;
	transitions?: Array<{ target: string; commitment?: boolean; policy?: ActionPolicy; allowPendingAcceptanceCriteria?: boolean; repetition?: { mode: "finite"; maxTraversals: number } | { mode: "exit-condition"; condition: { field: string; operator: "eq" | "neq" | "gt" | "gte" | "lt" | "lte"; value: string | number | boolean | null } } | { mode: "timeout"; timeoutMs: number; timeoutResult: { type: "wait-human" } | { type: "transition"; target: string } } }>;
	preferredExecutor?: string;
	phases?: ResolvedStagePhases;
	activity?: ResolvedFlowActivity;
	provenance: "harness" | "workflow-instance" | "workflow-version";
	rework?: {
		target?: string;
		allowed_actors?: string[];
		create_ac?: boolean;
	};
	hooks?: {
		on_enter?: ResolvedStageHook[];
		on_exit?: ResolvedStageHook[];
	};
	auto_transitions?: Array<{
		from?: string;
		gate?: string;
		allow_claim?: boolean;
		condition?: string;
	}>;
}

export interface ResolvedFlowDefinition {
	id: string | null;
	source: "workflow-version" | "workflow-template" | "workflow-instance" | "legacy-fallback";
	harnessVersion: string | null;
	templateVersion: string | null;
	name: string;
	stages: ResolvedFlowStage[];
	roles: ResolvedFlowRole[];
	operations: Record<string, ResolvedFlowOperation>;
	warnings: FlowDefinitionWarning[];
	workflowVersionId?: string | null;
	workflowVersionNumber?: number | null;
	contentHash?: string | null;
}
