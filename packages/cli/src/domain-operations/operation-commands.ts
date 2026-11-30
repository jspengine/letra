/**
 * ITEM-45 (spec nextcommand-correto-em-direcao-e-recusa): the commands Letra
 * suggests to an agent, and the capability each one needs.
 *
 * A suggested command runs as it is: it carries actor, executor, capability and
 * the current revision. When Letra does not know the right capability it
 * suggests no command: a wrong command makes the agent claim with the wrong
 * capability and learn it only from the next refusal.
 */
import type { ResolvedFlowDefinition, ResolvedFlowRole, ResolvedFlowStage } from "@letra/types";

/** Double-quoted shell argument that survives bash and PowerShell. */
export function shellArg(value: string): string {
	return `"${value.replace(/["`$\\]/g, "")}"`;
}

/** The claim to run, with the values the domain accepts. */
export function claimCommand(
	itemId: string,
	actor: string,
	capability: string,
	input: { executorId: string; reason: string },
	revision: string,
): string {
	return `letra operation claim ${itemId} --actor ${actor} --executor ${input.executorId} --capability ${capability} --expected-revision ${revision} --reason ${shellArg(input.reason)}`;
}

/**
 * Capability of the work a stage does, by stage id. This is the second source
 * of the capability: an operation that works the item (see
 * {@link STAGE_WORK_OPERATIONS}) needs the claim of the stage's own work, and
 * `capabilities[0]` of a role is just the first line of its YAML (it was
 * `read_code` for the implementer and for the analyst, ITEM-91 and ITEM-60).
 * A stage that is not here has no known capability.
 */
export const STAGE_CAPABILITY: Readonly<Record<string, string>> = {
	design: "write_spec",
	code: "write_code",
	review: "review_code",
	security: "security_scan",
};

/**
 * Operations that carry out the work of the stage the item is in. They only
 * check that the caller holds the live claim (no capability is compared), so
 * the claim to take is the one for the stage's own work.
 */
export const STAGE_WORK_OPERATIONS: ReadonlySet<string> = new Set([
	"complete_ac",
	"submit_evidence",
	"link_item_spec",
	"request_passage",
	// execution_event: the operation name of an event is its status.
	"started",
	"heartbeat",
	"succeeded",
	"failed",
]);

/**
 * Operations that name their own capability, by the operation name the refusal
 * carries. The flow's own declaration (`operations.<key>.required_capability`)
 * wins over this default; `flowKey` is where the flow declares the operation.
 */
export const OPERATION_CAPABILITY: Readonly<
	Record<string, { flowKey: string; capability: string }>
> = {
	security_review: { flowKey: "security_review", capability: "security_scan" },
	request_rework: { flowKey: "rework", capability: "review_code" },
};

/** Capability the refused operation needs in the stage; undefined when unknown. */
export function requiredCapability(
	operation: string,
	stageId: string,
	flow?: Pick<ResolvedFlowDefinition, "operations"> | null,
): string | undefined {
	const named = OPERATION_CAPABILITY[operation];
	if (named) return flow?.operations?.[named.flowKey]?.requiredCapability ?? named.capability;
	if (STAGE_WORK_OPERATIONS.has(operation)) return STAGE_CAPABILITY[stageId];
	return undefined;
}

/** The roles that staff a stage, with their capabilities. */
function stageRoles(flow: ResolvedFlowDefinition, stage: ResolvedFlowStage): ResolvedFlowRole[] {
	if (stage.roles?.length) return stage.roles;
	return flow.roles.filter((role) => stage.agents.includes(role.id));
}

/**
 * The role and capability of the claim a refused operation needs: the
 * capability from the table, and the caller's role when it staffs the stage
 * with that capability, otherwise the first stage role that has it. Never a
 * capability the role lacks.
 */
export function claimTarget(
	flow: ResolvedFlowDefinition,
	stage: ResolvedFlowStage,
	operation: string,
	actor: string | undefined,
): { role: string; capability: string } | undefined {
	const capability = requiredCapability(operation, stage.id, flow);
	if (!capability) return undefined;
	const eligible = stageRoles(flow, stage).filter((role) =>
		role.capabilities.includes(capability),
	);
	const role = eligible.find((candidate) => candidate.id === actor) ?? eligible[0];
	return role ? { role: role.id, capability } : undefined;
}

/**
 * Capability of a retry of a claim for a role: the one the caller sent when the
 * role has it, otherwise the stage's own work when the role has that, otherwise
 * none (the caller then suggests no command).
 */
export function retryCapability(
	role: ResolvedFlowRole | { id: string; capabilities: string[] } | undefined,
	requested: string,
	stageId: string,
): string | undefined {
	if (!role) return undefined;
	if (role.capabilities.length === 0) return requested;
	if (role.capabilities.includes(requested)) return requested;
	const stageWork = STAGE_CAPABILITY[stageId];
	return stageWork && role.capabilities.includes(stageWork) ? stageWork : undefined;
}
