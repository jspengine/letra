/**
 * The one place an `mcp:<client>` actor becomes a role (ITEM-90).
 *
 * An MCP session acts as `mcp:<client>`. The claim turns it into a role (the
 * one the stage and the capability select) and records that role on the item;
 * every later operation compares the actor with that claim. Before this module
 * the claim and the other operations resolved the actor by different rules, so
 * in a workspace without `runtimeBindings` the claim was accepted and the next
 * operation was refused with CLAIM_REQUIRED. Nothing outside this file decides
 * which role an MCP actor is.
 */
import { loadAgents } from "../agents/service.js";
import { resolveActiveFlow } from "../flow-definition/resolve.js";

export function isMcpActor(actor: string | null | undefined): actor is string {
	return typeof actor === "string" && actor.startsWith("mcp:");
}

export interface RoleLike {
	id: string;
	capabilities: readonly string[];
}

/** The part of an item an actor is resolved against: its stage and who holds the claim. */
export interface ActorItem {
	id?: string | null;
	stage: string;
	workflowVersionId?: string | null;
	claimedBy?: string | null;
	claimExecutorId?: string | null;
	claimCapability?: string | null;
}

/**
 * The role an MCP actor takes when it claims. An active handoff names its
 * recipient. Otherwise the stage must have exactly one role with the capability
 * asked for; with none or several the actor stays `mcp:<client>`, and later
 * operations accept it as the holder because it is what the claim recorded.
 */
export function resolveClaimActor(input: {
	requestedActor: string;
	handoffTo?: string | null;
	workflowRoles: readonly RoleLike[];
	stageRoles: readonly RoleLike[];
	capability: string;
}): string {
	if (!isMcpActor(input.requestedActor)) return input.requestedActor;
	if (
		input.handoffTo &&
		[...input.workflowRoles, ...input.stageRoles].some((role) => role.id === input.handoffTo)
	) {
		return input.handoffTo;
	}
	const candidates = input.stageRoles.filter((role) =>
		role.capabilities.includes(input.capability),
	);
	const [only] = candidates;
	return candidates.length === 1 && only ? only.id : input.requestedActor;
}

/**
 * The role an executor holds on an item it already claimed: the claim's own
 * role, when the executor is the one on the claim and the role belongs to the
 * item's stage with the capability the claim used. The proof of identity is the
 * same as at claim time (executor and role), so this is neither looser nor
 * stricter than the claim. Without an executor there is nothing to prove, and
 * no role is inferred.
 */
export function claimantRole(
	item: ActorItem,
	stageRoles: readonly RoleLike[],
	executorId: string | undefined,
): string | null {
	if (
		!executorId ||
		!item.claimedBy ||
		!item.claimCapability ||
		item.claimExecutorId !== executorId
	)
		return null;
	const role = stageRoles.find((candidate) => candidate.id === item.claimedBy);
	return role?.capabilities.includes(item.claimCapability) ? role.id : null;
}

/** Role of an `mcp:<executor>` actor from the executor bindings in agents.json, when exactly one matches. */
function roleFromBindings(
	workspaceRoot: string,
	actor: string,
	stageId: string,
	executorId?: string,
): string | null {
	const executorName = actor.slice(4);
	if (!executorName) return null;
	try {
		const bindings = loadAgents(workspaceRoot).runtimeBindings ?? [];
		for (const candidate of new Set(
			[executorName, executorId].filter((value): value is string => Boolean(value)),
		)) {
			const roles = [
				...new Set(
					bindings
						.filter(
							(binding) =>
								binding.executorId === candidate &&
								binding.stageIds.includes(stageId),
						)
						.map((binding) => binding.roleId),
				),
			];
			const [only] = roles;
			if (roles.length === 1 && only) return only;
		}
	} catch {
		// An unreadable registry leaves the actor as it is.
	}
	return null;
}

function stageRolesOf(workspaceRoot: string, item: ActorItem): readonly RoleLike[] {
	try {
		const flow = resolveActiveFlow(workspaceRoot, {
			itemId: item.id ?? undefined,
			workflowVersionId: item.workflowVersionId ?? undefined,
		}).flow;
		const stage = flow?.stages.find((candidate) => candidate.id === item.stage);
		return (
			stage?.roles ?? (flow?.roles ?? []).filter((role) => stage?.agents.includes(role.id))
		);
	} catch {
		return [];
	}
}

/**
 * The actor an operation compares with the claim. A non-MCP actor is returned
 * as it came. An MCP actor resolves, in order, by the executor bindings (as
 * before), and then by the claim it holds on the item.
 */
export function resolveOperationActor(
	workspaceRoot: string,
	actor: string,
	item: ActorItem | null | undefined,
	executorId?: string,
): string {
	if (!isMcpActor(actor)) return actor;
	const viaBindings = roleFromBindings(workspaceRoot, actor, item?.stage ?? "", executorId);
	if (viaBindings) return viaBindings;
	if (!item?.stage) return actor;
	return claimantRole(item, stageRolesOf(workspaceRoot, item), executorId) ?? actor;
}
