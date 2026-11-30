import {
	type ActionPolicy,
	type GateDecision,
	normalizeStageZone,
	POLICY_ACTORS,
	POLICY_AGENT_MODES,
	POLICY_PRESENCES,
	type PolicyActor,
	type PolicyAgentMode,
	type PolicyPresence,
	type ResolvedFlowGate,
	type ResolvedFlowStage,
	type ResolvedGateDecisionRule,
	STAGE_ACTION_NAMES,
	type StageActionName,
	type StageActors,
	PULL_ORDERS,
	type PullOrder,
	type StagePull,
} from "@letra/types";

/**
 * ITEM-69 (spec zonas-e-politica-por-acao, ADR fila-priorizada D1, D3, D6):
 * who may act, as what kind of delegate and with what supervision is declared
 * by the published workflow version. This module only reads and checks those
 * declarations; it knows no stage by name.
 */

export interface PolicyValidationError {
	code: string;
	message: string;
	path: string;
}

const GATE_DECISIONS: readonly GateDecision[] = ["approve", "request-changes", "reject"];

/** Validates a declared policy object; every error carries `POLICY_INVALID` and the path. */
export function validatePolicy(value: unknown, path: string): PolicyValidationError[] {
	if (value === undefined) return [];
	if (!value || typeof value !== "object" || Array.isArray(value))
		return [
			{
				code: "POLICY_INVALID",
				message: "a política deve ser um objeto com actors, agent e presence",
				path,
			},
		];
	const errors: PolicyValidationError[] = [];
	const policy = value as Record<string, unknown>;
	for (const key of Object.keys(policy)) {
		if (!["actors", "agent", "presence"].includes(key))
			errors.push({
				code: "POLICY_INVALID",
				message: `campo de política desconhecido: ${key}`,
				path: `${path}.${key}`,
			});
	}
	if (policy.actors !== undefined) {
		if (!Array.isArray(policy.actors) || policy.actors.length === 0)
			errors.push({
				code: "POLICY_INVALID",
				message: "actors deve ser uma lista não vazia com human e/ou agent",
				path: `${path}.actors`,
			});
		else
			for (const [index, actor] of policy.actors.entries())
				if (!POLICY_ACTORS.includes(actor as PolicyActor))
					errors.push({
						code: "POLICY_INVALID",
						message: `actor ${String(actor)} inválido; use human ou agent`,
						path: `${path}.actors.${index}`,
					});
	}
	if (policy.agent !== undefined && !POLICY_AGENT_MODES.includes(policy.agent as PolicyAgentMode))
		errors.push({
			code: "POLICY_INVALID",
			message: `agent ${String(policy.agent)} inválido; use on-request ou autonomous`,
			path: `${path}.agent`,
		});
	if (
		policy.presence !== undefined &&
		!POLICY_PRESENCES.includes(policy.presence as PolicyPresence)
	)
		errors.push({
			code: "POLICY_INVALID",
			message: `presence ${String(policy.presence)} inválido; use none ou required`,
			path: `${path}.presence`,
		});
	return errors;
}

/** Validates `actions` of a stage: known action names, each value a policy. */
export function validateStageActions(value: unknown, path: string): PolicyValidationError[] {
	if (value === undefined) return [];
	if (!value || typeof value !== "object" || Array.isArray(value))
		return [
			{
				code: "POLICY_INVALID",
				message: "actions deve ser um objeto indexado pela ação",
				path,
			},
		];
	const errors: PolicyValidationError[] = [];
	for (const [action, policy] of Object.entries(value as Record<string, unknown>)) {
		if (!STAGE_ACTION_NAMES.includes(action as StageActionName)) {
			errors.push({
				code: "POLICY_INVALID",
				message: `ação desconhecida: ${action}; use ${STAGE_ACTION_NAMES.join(", ")}`,
				path: `${path}.${action}`,
			});
			continue;
		}
		errors.push(...validatePolicy(policy, `${path}.${action}`));
	}
	return errors;
}

/** Copies a declared policy keeping only valid fields (the published content was validated). */
export function readPolicy(value: unknown): ActionPolicy | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const policy: ActionPolicy = {};
	if (Array.isArray(raw.actors))
		policy.actors = raw.actors.filter((actor): actor is PolicyActor =>
			POLICY_ACTORS.includes(actor as PolicyActor),
		);
	if (POLICY_AGENT_MODES.includes(raw.agent as PolicyAgentMode))
		policy.agent = raw.agent as PolicyAgentMode;
	if (POLICY_PRESENCES.includes(raw.presence as PolicyPresence))
		policy.presence = raw.presence as PolicyPresence;
	return policy;
}

export function readStageActions(value: unknown): ResolvedFlowStage["actions"] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const actions: NonNullable<ResolvedFlowStage["actions"]> = {};
	for (const [action, policy] of Object.entries(value as Record<string, unknown>)) {
		if (!STAGE_ACTION_NAMES.includes(action as StageActionName)) continue;
		const read = readPolicy(policy);
		if (read) actions[action as StageActionName] = read;
	}
	return Object.keys(actions).length > 0 ? actions : undefined;
}

/** Gate decisions in the published version: the string form or `{ target, commitment, policy }`. */
export function readGateDecisions(value: unknown): {
	decisions: Partial<Record<GateDecision, string>>;
	rules: Partial<Record<GateDecision, ResolvedGateDecisionRule>>;
} | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const decisions: Partial<Record<GateDecision, string>> = {};
	const rules: Partial<Record<GateDecision, ResolvedGateDecisionRule>> = {};
	for (const decision of GATE_DECISIONS) {
		const raw = (value as Record<string, unknown>)[decision];
		if (typeof raw === "string" && raw.trim()) decisions[decision] = raw.trim();
		else if (
			raw &&
			typeof raw === "object" &&
			typeof (raw as { target?: unknown }).target === "string"
		) {
			const rule = raw as { target: string; commitment?: unknown; policy?: unknown };
			decisions[decision] = rule.target.trim();
			rules[decision] = {
				target: rule.target.trim(),
				...(rule.commitment === true ? { commitment: true } : {}),
				...(rule.policy !== undefined ? { policy: readPolicy(rule.policy) } : {}),
			};
		}
	}
	return Object.keys(decisions).length > 0 ? { decisions, rules } : null;
}

/** ITEM-71: `wip` and `pull` as the published version declares them; invalid values are dropped (they were rejected at publication). */
export function readWip(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

export function readPull(value: unknown): StagePull | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.from !== "string" || !raw.from.trim()) return undefined;
	const order = PULL_ORDERS.includes(raw.order as PullOrder) ? (raw.order as PullOrder) : undefined;
	return { from: raw.from.trim(), ...(order ? { order } : {}) };
}

/** Zone of a stage declaration: the declared one (old values read as new), else inferred; `ready` is never inferred. */
export function resolveStageZone(
	declared: unknown,
	position: { final: boolean; first: boolean },
): ReturnType<typeof normalizeStageZone> {
	return (
		normalizeStageZone(declared) ??
		(position.final ? "done" : position.first ? "preparation" : "flow")
	);
}

/**
 * ITEM-71 AC1: `wip` is a positive integer; `pull` is `{ from, order? }` where `from` is a
 * stage of zone `ready` and `order` is one of the declared rules. A stage with neither
 * is valid: no limit, order `rank`.
 */
function validateWipAndPull(
	// biome-ignore lint/suspicious/noExplicitAny: published content is untyped JSON, validated field by field here.
	stage: Record<string, any> | undefined,
	base: string,
	zoneOf: Map<string, string | undefined>,
): PolicyValidationError[] {
	const errors: PolicyValidationError[] = [];
	if (stage?.wip !== undefined && readWip(stage.wip) === undefined)
		errors.push({
			code: "WIP_INVALID",
			message: `wip do estágio ${stage?.id} deve ser um inteiro positivo; recebeu ${JSON.stringify(stage.wip)}`,
			path: `${base}.wip`,
		});
	if (stage?.pull === undefined) return errors;
	const pull = stage.pull as unknown;
	if (!pull || typeof pull !== "object" || Array.isArray(pull)) {
		errors.push({
			code: "PULL_INVALID",
			message: "pull deve ser um objeto { from, order }",
			path: `${base}.pull`,
		});
		return errors;
	}
	const raw = pull as Record<string, unknown>;
	for (const key of Object.keys(raw))
		if (!["from", "order"].includes(key))
			errors.push({
				code: "PULL_INVALID",
				message: `campo desconhecido em pull: ${key}`,
				path: `${base}.pull.${key}`,
			});
	if (typeof raw.from !== "string" || !raw.from.trim())
		errors.push({
			code: "PULL_INVALID",
			message: "pull.from deve ser o id de um estágio de zona ready",
			path: `${base}.pull.from`,
		});
	else if (zoneOf.get(raw.from.trim()) !== "ready")
		errors.push({
			code: "PULL_FROM_NOT_READY",
			message: `pull.from aponta para ${raw.from}, que não é um estágio de zona ready`,
			path: `${base}.pull.from`,
		});
	if (raw.order !== undefined && !PULL_ORDERS.includes(raw.order as PullOrder))
		errors.push({
			code: "PULL_ORDER_INVALID",
			message: `pull.order ${String(raw.order)} inválido; use ${PULL_ORDERS.join(", ")}`,
			path: `${base}.pull.order`,
		});
	return errors;
}
/**
 * Validates zones, policies and commitment of a workflow definition's stages
 * (AC1, AC2, AC8). The caller adds these errors to its own validation.
 */
export function validateZonesAndPolicy(
	// biome-ignore lint/suspicious/noExplicitAny: published content is untyped JSON, validated field by field here.
	stages: Array<Record<string, any>>,
): PolicyValidationError[] {
	const errors: PolicyValidationError[] = [];
	const zoneOf = new Map<string, string | undefined>();
	for (const [index, stage] of stages.entries()) {
		if (typeof stage?.id !== "string") continue;
		const zone = resolveStageZone(stage.zone, {
			final: stage.final === true,
			first: index === 0,
		});
		zoneOf.set(stage.id, zone);
	}
	const commitmentEdge = (target: unknown, commitment: unknown, path: string, kind: string) => {
		if (commitment !== undefined && typeof commitment !== "boolean") {
			errors.push({
				code: "COMMITMENT_INVALID",
				message: `commitment deve ser true ou false (${kind})`,
				path: `${path}.commitment`,
			});
			return;
		}
		if (typeof target !== "string" || !zoneOf.has(target)) return;
		const ready = zoneOf.get(target) === "ready";
		if (ready && commitment !== true)
			errors.push({
				code: "COMMITMENT_REQUIRED",
				message: `${kind} para o estágio ${target} (zona ready) precisa de commitment: true; só a transição de compromisso entra na fila ready`,
				path,
			});
		if (!ready && commitment === true)
			errors.push({
				code: "COMMITMENT_TARGET_INVALID",
				message: `${kind} com commitment: true deve ter destino numa zona ready; ${target} não é`,
				path,
			});
	};
	for (const [index, stage] of stages.entries()) {
		const base = `stages.${index}`;
		if (stage?.zone !== undefined && !normalizeStageZone(stage.zone))
			errors.push({
				code: "STAGE_ZONE_INVALID",
				message: `zone ${String(stage.zone)} do estágio ${stage?.id} é inválida; use preparation, ready, flow ou done (todo e doing ainda são aceitos)`,
				path: `${base}.zone`,
			});
		errors.push(...validateStageActions(stage?.actions, `${base}.actions`));
		errors.push(...validateWipAndPull(stage, base, zoneOf));
		for (const [transitionIndex, transition] of (Array.isArray(stage?.transitions)
			? stage.transitions
			: []
		).entries()) {
			const path = `${base}.transitions.${transitionIndex}`;
			errors.push(...validatePolicy(transition?.policy, `${path}.policy`));
			commitmentEdge(transition?.target, transition?.commitment, path, "a transição");
		}
		const decisions =
			stage?.gate && typeof stage.gate === "object" ? stage.gate.decisions : undefined;
		if (decisions && typeof decisions === "object" && !Array.isArray(decisions)) {
			for (const [decision, rule] of Object.entries(decisions as Record<string, unknown>)) {
				const path = `${base}.gate.decisions.${decision}`;
				if (!GATE_DECISIONS.includes(decision as GateDecision)) {
					errors.push({
						code: "GATE_DECISION_INVALID",
						message: `decisão de gate desconhecida: ${decision}`,
						path,
					});
					continue;
				}
				if (typeof rule === "string") {
					commitmentEdge(rule, undefined, path, `a decisão ${decision}`);
					continue;
				}
				if (
					!rule ||
					typeof rule !== "object" ||
					typeof (rule as { target?: unknown }).target !== "string"
				) {
					errors.push({
						code: "GATE_DECISION_INVALID",
						message: `a decisão ${decision} deve ser um estágio ou { target, commitment, policy }`,
						path,
					});
					continue;
				}
				const objectRule = rule as {
					target: string;
					commitment?: unknown;
					policy?: unknown;
				};
				for (const key of Object.keys(objectRule))
					if (!["target", "commitment", "policy"].includes(key))
						errors.push({
							code: "GATE_DECISION_INVALID",
							message: `campo desconhecido na decisão ${decision}: ${key}`,
							path: `${path}.${key}`,
						});
				errors.push(...validatePolicy(objectRule.policy, `${path}.policy`));
				commitmentEdge(
					objectRule.target,
					objectRule.commitment,
					path,
					`a decisão ${decision}`,
				);
			}
		}
	}
	return errors;
}

/** The policy that governs one operation, with every field resolved. */
export interface EffectivePolicy {
	actors: PolicyActor[];
	agent: PolicyAgentMode;
	presence: PolicyPresence;
	/** Whether `presence` was declared (on the action, transition or decision). */
	presenceDeclared: boolean;
}

/** D2 of the earlier ADR: `any` is humans and agents, `human-only` is humans. */
export function actorsFromStage(actors: StageActors | undefined): PolicyActor[] {
	return actors === "human-only" ? ["human"] : ["human", "agent"];
}

/**
 * Effective policy: the declared one (action, transition or decision);
 * otherwise the stage's `actors`; otherwise `any`. Without `agent` it is
 * `autonomous`; without `presence` it is `defaultPresence` (`none`, except a
 * decision of a `type: human` gate, whose DSL meaning is `required`).
 */
export function effectivePolicy(
	declared: ActionPolicy | undefined,
	stageActors: StageActors | undefined,
	defaultPresence: PolicyPresence = "none",
): EffectivePolicy {
	return {
		actors: declared?.actors?.length ? [...declared.actors] : actorsFromStage(stageActors),
		agent: declared?.agent ?? "autonomous",
		presence: declared?.presence ?? defaultPresence,
		presenceDeclared: declared?.presence !== undefined,
	};
}

/** Policy of a stage action (`actions.<action>`), falling back to the stage's `actors`. */
export function stageActionPolicy(
	stage: Pick<ResolvedFlowStage, "actors" | "actions"> | undefined,
	action: StageActionName,
): EffectivePolicy {
	return effectivePolicy(stage?.actions?.[action], stage?.actors);
}

/** Policy of the declared edge `source → target`, falling back to the source stage's `actors`. */
export function transitionPolicy(
	source: Pick<ResolvedFlowStage, "actors" | "transitions"> | undefined,
	targetStageId: string,
): EffectivePolicy {
	const edge = source?.transitions?.find((transition) => transition.target === targetStageId);
	return effectivePolicy(edge?.policy, source?.actors);
}

/** Policy of a gate decision; a `type: human` gate means `presence: required` unless declared. */
export function gateDecisionPolicy(
	stage: Pick<ResolvedFlowStage, "actors"> | undefined,
	gate: Pick<ResolvedFlowGate, "type" | "decisionRules">,
	decision: GateDecision,
): EffectivePolicy {
	return effectivePolicy(
		gate.decisionRules?.[decision]?.policy,
		stage?.actors,
		gate.type === "human" ? "required" : "none",
	);
}

/** What a presence proof signs for each operation, so CLI, board and domain build the same payload. */
export const PRESENCE_OPERATIONS = {
	create: "item.create",
	update: "item.update",
	delete: "item.delete",
	activate: "item.activate",
	reorder: "item.reorder",
	transition: "transition.commit",
} as const;

export function itemActionPresenceDetails(input: {
	itemId?: string | null;
	stage?: string | null;
	expectedRevision: string;
}): Record<string, unknown> {
	return {
		itemId: input.itemId ?? null,
		stage: input.stage ?? null,
		expectedRevision: input.expectedRevision,
	};
}

export function transitionPresenceDetails(input: {
	itemId: string;
	from: string;
	to: string;
	expectedRevision: string;
}): Record<string, unknown> {
	return {
		itemId: input.itemId,
		from: input.from,
		to: input.to,
		expectedRevision: input.expectedRevision,
	};
}
