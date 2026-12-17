import {
	type Item,
	loadWorkflow,
	updateWorkflowConfig,
	writeWorkflow,
} from "../commands/flow-init.js";
import type { HandoffPayload } from "../harness/types.js";
import { logEntry } from "../session-log.js";

/** Lease of an orchestrator claim when the executor declares no maxExecutionTime. */
export const DEFAULT_ORCHESTRATOR_LEASE_MS = 1_800_000;

/**
 * When the persisted claim of an item lapses: its `claimExpiresAt`, or, for a
 * claim written before the lease was persisted, `claimedAt` plus the default
 * lease. NaN when the item records neither (nothing to hold the item with).
 */
export function claimLeaseExpiry(item: Item): number {
	if (item.claimExpiresAt) return Date.parse(item.claimExpiresAt);
	if (item.claimedAt) return Date.parse(item.claimedAt) + DEFAULT_ORCHESTRATOR_LEASE_MS;
	return Number.NaN;
}

/** Whether another executor holds the item under a lease that has not lapsed. */
function heldByAnother(item: Item, executorId: string, now: number): boolean {
	if (!item.claimedBy || item.claimedBy === executorId) return false;
	const expiry = claimLeaseExpiry(item);
	return Number.isFinite(expiry) && now < expiry;
}

/**
 * The compatibility orchestrator is intentionally only a coordinator.  All
 * durable claim, handoff, retry and reclaim mutations go through this
 * gateway, which is the same workflow writer used by the domain operations.
 * Keeping this boundary explicit prevents the legacy coordinator from
 * becoming a second state machine.
 */
export interface GatewayResult {
	ok: boolean;
	reason?: string;
}

export interface ClaimInput {
	itemId: string;
	executorId: string;
	agentId: string;
	/** Lease of this claim; persisted as `claimExpiresAt`. Defaults to DEFAULT_ORCHESTRATOR_LEASE_MS. */
	leaseMs?: number;
}

export interface ClaimResult extends GatewayResult {
	/** The handoff to the claiming agent that this claim consumed, as read under the lock. */
	handoff?: NonNullable<Item["handoff"]>;
}

/**
 * Every method settles only after the workflow is persisted under the
 * workspace transaction lock. Reporting `ok` before the write (the previous
 * behaviour) let callers read stale state and silently dropped write errors.
 */
export interface OrchestratorGateway {
	emitHandoff(root: string, payload: HandoffPayload): Promise<GatewayResult>;
	/**
	 * Claims the item in the store. The check (no other executor holds an
	 * unexpired lease, no handoff to another agent) and the write happen in one
	 * read under the workspace lock: the store is the only record of the claim.
	 */
	claim(root: string, input: ClaimInput): Promise<ClaimResult>;
	/** Releases the claims of the items whose lease, re-read under the lock, has lapsed. */
	reclaim(root: string, itemIds: string[]): Promise<GatewayResult>;
	retry(
		root: string,
		input: {
			itemId: string;
			deadLetter?: boolean;
			handoff: HandoffPayload;
			retryCount: number;
			lastOperationKey?: string;
		},
	): Promise<GatewayResult>;
}

async function persist(
	root: string,
	options: Parameters<typeof writeWorkflow>[1],
): Promise<GatewayResult> {
	try {
		const written = await writeWorkflow(root, options);
		// A refused write resolves with ok:false; reporting it as ok left the
		// orchestrator believing a handoff or retry it never persisted.
		if (!written.ok) return { ok: false, reason: written.error ?? "WORKFLOW_WRITE_FAILED" };
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Canonical persistence adapter for the legacy coordinator's compatibility API. */
export class CanonicalOrchestratorGateway implements OrchestratorGateway {
	async emitHandoff(root: string, payload: HandoffPayload): Promise<GatewayResult> {
		const workflow = loadWorkflow(root);
		const item = workflow?.items.find((entry) => entry.id === payload.itemId);
		if (!workflow || !item) return { ok: false, reason: `Item ${payload.itemId} not found` };
		item.handoff = {
			from: payload.from,
			to: payload.to,
			summary: payload.summary,
			evidence: payload.evidence,
			timestamp: payload.timestamp,
			expiresAt: payload.expiresAt,
			executorId: payload.executorId,
		};
		workflow.updatedAt = new Date().toISOString();
		const persisted = await persist(root, {
			workflow,
			source: "orchestrator-gateway",
			itemId: item.id,
			skipSitrep: true,
			skipLog: true,
			quiet: true,
			confineAdapterWrites: true,
		});
		if (!persisted.ok) return persisted;
		logEntry(root, "handoff_emitted", `Handoff emitted to ${payload.to}`, {
			itemId: payload.itemId,
			from: payload.from,
			to: payload.to,
			summary: payload.summary,
			evidence: payload.evidence,
		});
		return { ok: true };
	}

	async claim(root: string, input: ClaimInput): Promise<ClaimResult> {
		let consumed: NonNullable<Item["handoff"]> | undefined;
		const written = await updateWorkflowConfig(root, {
			source: "orchestrator-gateway",
			skipSitrep: true,
			skipLog: true,
			quiet: true,
			mutate: (workflow) => {
				const item = workflow.items.find((entry) => entry.id === input.itemId);
				if (!item) return { status: 404, error: `Item ${input.itemId} not found` };
				const now = Date.now();
				if (heldByAnother(item, input.executorId, now))
					return { status: 409, error: `Item already claimed by ${item.claimedBy}` };
				if (item.handoff && item.handoff.to !== input.agentId)
					return {
						status: 409,
						error: `Item handoff is for ${item.handoff.to}, not ${input.agentId}`,
					};
				consumed = item.handoff ? { ...item.handoff } : undefined;
				item.handoff = undefined;
				item.claimedBy = input.executorId;
				item.claimedAt = new Date(now).toISOString();
				item.claimExpiresAt = new Date(
					now + (input.leaseMs ?? DEFAULT_ORCHESTRATOR_LEASE_MS),
				).toISOString();
			},
		});
		if (!written.ok) return { ok: false, reason: written.error };
		logEntry(root, "item_claim", `Claimed by ${input.executorId}`, {
			itemId: input.itemId,
			executorId: input.executorId,
			agentId: input.agentId,
		});
		return { ok: true, handoff: consumed };
	}

	async reclaim(root: string, itemIds: string[]): Promise<GatewayResult> {
		if (itemIds.length === 0) return { ok: true };
		const reclaimed: string[] = [];
		const written = await updateWorkflowConfig(root, {
			source: "orchestrator-gateway",
			skipSitrep: true,
			skipLog: true,
			quiet: true,
			mutate: (workflow) => {
				const now = Date.now();
				for (const itemId of itemIds) {
					const item = workflow.items.find((entry) => entry.id === itemId);
					// Re-read under the lock: a claim renewed since the caller looked is kept.
					if (!item?.claimedBy || !(now >= claimLeaseExpiry(item))) continue;
					item.claimedBy = undefined;
					item.claimedAt = undefined;
					item.claimExpiresAt = undefined;
					item.claimExecutorId = undefined;
					item.claimCapability = undefined;
					item.claimRevision = undefined;
					item.claimTtlMinutes = undefined;
					reclaimed.push(itemId);
				}
			},
		});
		if (!written.ok) return { ok: false, reason: written.error };
		for (const itemId of reclaimed)
			logEntry(root, "item_reclaim", "Item reclaimed after persisted lease expiry", {
				itemId,
			});
		return { ok: true };
	}

	async retry(
		root: string,
		input: {
			itemId: string;
			deadLetter?: boolean;
			handoff: HandoffPayload;
			retryCount: number;
			lastOperationKey?: string;
		},
	): Promise<GatewayResult> {
		const workflow = loadWorkflow(root);
		const item = workflow?.items.find((entry) => entry.id === input.itemId);
		if (!workflow || !item) return { ok: false, reason: `Item ${input.itemId} not found` };
		item.handoff = {
			from: input.handoff.from,
			to: input.handoff.to,
			summary: input.handoff.summary,
			evidence: input.handoff.evidence,
			timestamp: input.handoff.timestamp,
			expiresAt: input.handoff.expiresAt,
			executorId: input.handoff.executorId,
		};
		item.retryCount = input.retryCount;
		if (input.lastOperationKey) item.lastOperationKey = input.lastOperationKey;
		workflow.updatedAt = input.handoff.timestamp;
		const persisted = await persist(root, {
			workflow,
			source: "orchestrator-gateway",
			itemId: input.itemId,
			skipSitrep: true,
			skipLog: true,
			quiet: true,
			confineAdapterWrites: true,
		});
		if (!persisted.ok) return persisted;
		logEntry(
			root,
			"handoff_emitted",
			input.deadLetter ? "Retry dead-lettered to human" : "Handoff re-emitted after retry",
			{
				itemId: input.itemId,
				details: {
					retry: true,
					deadLetter: Boolean(input.deadLetter),
					executorId: input.handoff.executorId,
				},
			},
		);
		return { ok: true };
	}
}
