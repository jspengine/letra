/**
 * ITEM-71 (spec proximo-trabalho): which item an actor of a role should take next.
 *
 * A pure reading of the workflow and the published flow. It knows no stage by name:
 * the stages an actor may work in come from the roles of the published flow, where an
 * item waits from its zone (`flow`, or `ready` when a flow stage pulls from it), the
 * limit from `wip`, and the order from `pull.order`.
 */
import type { PullOrder, ResolvedFlowDefinition, ResolvedFlowStage } from "@letra/types";
import { normalizeStageZone } from "@letra/types";
import type { Item, Workflow } from "../commands/flow-init.js";

export interface Candidate {
	item: Item;
	/** The stage the item is in now. */
	from: ResolvedFlowStage;
	/** The stage the work happens in; differs from `from` when the item is pulled from `ready`. */
	target: ResolvedFlowStage;
	/** True when taking it moves the item out of a `ready` stage. */
	pulled: boolean;
}

export interface WipBlock {
	stageId: string;
	limit: number;
	occupants: string[];
	/** The items that would have been pulled. */
	waiting: string[];
}

export interface WorkSelection {
	/** Ordered: the first is the one to take. */
	eligible: Candidate[];
	/** The flow stages the roles may work in. */
	roleStageIds: string[];
	blocked: {
		wip: WipBlock[];
		/** Items with a live claim. */
		claimed: string[];
		/** Items waiting on a dependency that is not done. */
		dependencies: string[];
		/** Items reserved by a live handoff to someone else. */
		handoff: string[];
	};
	/** How many items sit in the queues the roles read from, whatever their state. */
	queued: number;
}

export function staffs(stage: ResolvedFlowStage, roles: readonly string[]): boolean {
	return roles.some((role) => stage.roleIds.includes(role));
}

/** The stages of zone `flow` that one of the roles staffs, in flow order. */
export function roleFlowStages(flow: ResolvedFlowDefinition, roles: readonly string[]): ResolvedFlowStage[] {
	return flow.stages
		.filter((stage) => normalizeStageZone(stage.zone) === "flow" && staffs(stage, roles))
		.sort((a, b) => a.order - b.order);
}

export function hasLiveClaim(item: Item, now: number): boolean {
	if (!item.claimedBy) return false;
	if (!item.claimExpiresAt) return true;
	const expires = Date.parse(item.claimExpiresAt);
	return !Number.isFinite(expires) || expires > now;
}

function isDone(workflow: Workflow, flow: ResolvedFlowDefinition, itemId: string): boolean {
	const item = workflow.items.find((candidate) => candidate.id === itemId);
	if (!item) return true; // a dependency that no longer exists blocks nothing
	const stage = flow.stages.find((candidate) => candidate.id === item.stage);
	return normalizeStageZone(stage?.zone) === "done";
}

function reservedForOthers(item: Item, roles: readonly string[], now: number): boolean {
	const handoff = item.handoff;
	if (!handoff || handoff.status === "accepted" || handoff.status === "completed") return false;
	const expires = Date.parse(handoff.expiresAt);
	const live = Number.isFinite(expires) && expires > now;
	return live && !roles.includes(handoff.to);
}

function arrival(item: Item): string {
	return item.stageEnteredAt ?? item.createdAt;
}

function byRank(a: Candidate, b: Candidate): number {
	const left = a.item.rank;
	const right = b.item.rank;
	if (left !== undefined && right !== undefined && left !== right) return left - right;
	if (left !== undefined && right === undefined) return -1;
	if (left === undefined && right !== undefined) return 1;
	return byFifo(a, b);
}

function byFifo(a: Candidate, b: Candidate): number {
	return arrival(a.item).localeCompare(arrival(b.item)) || a.item.id.localeCompare(b.item.id, undefined, { numeric: true });
}

/**
 * The order is the one the stage the work lands in declares; when the eligible items
 * land in more than one stage, the most downstream of them decides the rule, and
 * `downstream-first` puts the stage nearest to `done` first.
 */
function orderOf(candidates: Candidate[]): PullOrder {
	const downstream = [...candidates].sort((a, b) => b.target.order - a.target.order)[0];
	return downstream?.target.pull?.order ?? "rank";
}

export function sortCandidates(candidates: Candidate[]): Candidate[] {
	const rule = orderOf(candidates);
	const within = rule === "fifo" ? byFifo : byRank;
	return [...candidates].sort((a, b) => {
		if (rule === "downstream-first" && a.target.order !== b.target.order) return b.target.order - a.target.order;
		return within(a, b);
	});
}

export function selectWork(input: {
	workflow: Workflow;
	flow: ResolvedFlowDefinition;
	roles: readonly string[];
	now?: number;
}): WorkSelection {
	const { workflow, flow, roles } = input;
	const now = input.now ?? Date.now();
	const flowStages = roleFlowStages(flow, roles);
	const firstFlowStage = [...flow.stages]
		.filter((stage) => normalizeStageZone(stage.zone) === "flow")
		.sort((a, b) => a.order - b.order)[0];
	// Only the first flow stage pulls from `ready`, and only when it declares where from.
	const pullTarget =
		firstFlowStage && firstFlowStage.pull && staffs(firstFlowStage, roles) ? firstFlowStage : undefined;
	const stageById = new Map(flow.stages.map((stage) => [stage.id, stage] as const));

	const eligible: Candidate[] = [];
	const blocked: WorkSelection["blocked"] = { wip: [], claimed: [], dependencies: [], handoff: [] };
	const wipWaiting = new Map<string, string[]>();
	let queued = 0;

	for (const item of workflow.items) {
		const from = stageById.get(item.stage);
		if (!from) continue;
		const zone = normalizeStageZone(from.zone);
		let target: ResolvedFlowStage | undefined;
		let pulled = false;
		if (zone === "flow" && staffs(from, roles)) target = from;
		else if (zone === "ready" && pullTarget?.pull?.from === from.id) {
			target = pullTarget;
			pulled = true;
		}
		if (!target) continue;
		queued += 1;
		if (hasLiveClaim(item, now)) {
			blocked.claimed.push(item.id);
			continue;
		}
		if ((item.dependsOn ?? []).some((dependency) => !isDone(workflow, flow, dependency))) {
			blocked.dependencies.push(item.id);
			continue;
		}
		if (reservedForOthers(item, roles, now)) {
			blocked.handoff.push(item.id);
			continue;
		}
		// WIP gates the entry into a stage; an item already in it takes no new place.
		if (pulled && target.wip !== undefined) {
			const occupants = workflow.items.filter((other) => other.stage === target?.id && other.id !== item.id);
			if (occupants.length >= target.wip) {
				wipWaiting.set(target.id, [...(wipWaiting.get(target.id) ?? []), item.id]);
				continue;
			}
		}
		eligible.push({ item, from, target, pulled });
	}

	for (const [stageId, waiting] of wipWaiting) {
		const stage = stageById.get(stageId);
		if (!stage?.wip) continue;
		blocked.wip.push({
			stageId,
			limit: stage.wip,
			occupants: workflow.items.filter((item) => item.stage === stageId).map((item) => item.id),
			waiting,
		});
	}

	return {
		eligible: sortCandidates(eligible),
		roleStageIds: flowStages.map((stage) => stage.id),
		blocked,
		queued,
	};
}
