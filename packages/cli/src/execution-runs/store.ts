import type { RunEntity } from "@letra/types";
import { operationalStore } from "../storage/index.js";

const STORE_SCHEMA_VERSION = 1;

export interface ExecutionRunStore {
	schemaVersion: typeof STORE_SCHEMA_VERSION;
	runs: RunEntity[];
}

/**
 * A Run with an expired lease is durable history, not a selectable live direction.
 * A `queued` Run has no lease, so without `finishedItemIds` it would count as
 * active forever: pass the items already in a final stage (ITEM-87) and their
 * queued Runs stop being candidates.
 */
export function isRunActiveForDirection(run: RunEntity, now = Date.now(), finishedItemIds?: ReadonlySet<string>): boolean {
	if (!(run.status === "running" || run.status === "queued" || run.status === "waiting-human")) return false;
	if (run.status === "queued" && finishedItemIds?.has(run.itemId)) return false;
	if (!run.lease) return true;
	const expiresAt = Date.parse(run.lease.expiresAt);
	return Number.isFinite(expiresAt) && expiresAt > now;
}

export function readExecutionRuns(root: string): ExecutionRunStore {
	return { schemaVersion: STORE_SCHEMA_VERSION, runs: operationalStore(root).read().runs };
}

function validateRun(run: RunEntity): void {
	const required = [
		run.id,
		run.workspaceId,
		run.itemId,
		run.binding?.actorId,
		run.binding?.identityId,
		run.binding?.roleId,
		run.binding?.executorId,
		run.authorization?.actorId,
		run.authorization?.referenceId,
		run.authorization?.revision,
		run.workflowVersionId,
		run.cycle?.startedAt,
		run.directionRevision,
		run.createdAt,
		run.updatedAt,
	];
	if (required.some((value) => typeof value !== "string" || value.trim().length === 0)) {
		throw new Error("INVALID_RUN: identity, target, authorization, workflow version and timestamps are required");
	}
	const timestamps = [run.authorization.grantedAt, run.cycle.startedAt, run.createdAt, run.updatedAt];
	if (timestamps.some((value) => !Number.isFinite(Date.parse(value)))) throw new Error("INVALID_RUN: timestamps must be valid ISO dates");
	if (run.cycle.endedAt !== null && !Number.isFinite(Date.parse(run.cycle.endedAt))) throw new Error("INVALID_RUN: cycle end time must be a valid ISO date");
	if (!Number.isInteger(run.revision) || run.revision < 1 || !Number.isInteger(run.cycle.number) || run.cycle.number < 1) {
		throw new Error("INVALID_RUN: revision and cycle number must be positive integers");
	}
	if (run.lease && (!Number.isFinite(Date.parse(run.lease.expiresAt)) || run.lease.ttlMinutes <= 0 || (run.lease.heartbeatAt !== null && !Number.isFinite(Date.parse(run.lease.heartbeatAt))))) {
		throw new Error("INVALID_RUN: lease expiry, heartbeat and TTL are invalid");
	}
	if (run.result && !Number.isFinite(Date.parse(run.result.finishedAt))) {
		throw new Error("INVALID_RUN: result completion time is invalid");
	}
}

/** ITEM-140: one change of the Runs, applied by the operational store under its writer lock. */
function withLockedRunStore<T>(root: string, update: (store: ExecutionRunStore) => { store: ExecutionRunStore; result: T }): T {
	return operationalStore(root).apply({
		decide: (current) => {
			const updated = update({ schemaVersion: STORE_SCHEMA_VERSION, runs: current.runs });
			return { result: updated.result, runs: updated.store.runs };
		},
	});
}

/** Persist a validated Run as canonical workspace state using an atomic file replacement. */
export function createExecutionRun(root: string, run: RunEntity): ExecutionRunStore {
	validateRun(run);
	return withLockedRunStore(root, (store) => {
		if (store.runs.some((existing) => existing.id === run.id)) throw new Error(`RUN_ALREADY_EXISTS: ${run.id}`);
		const next = { ...store, runs: [...store.runs, structuredClone(run)] };
		return { store: next, result: next };
	});
}

/** Optimistically update one canonical Run while holding the cross-process writer lock. */
export function updateExecutionRun(
	root: string,
	runId: string,
	expectedRevision: number,
	update: (run: RunEntity) => RunEntity,
): RunEntity {
	return withLockedRunStore(root, (store) => {
		const index = store.runs.findIndex((run) => run.id === runId);
		if (index < 0) throw new Error(`RUN_NOT_FOUND: ${runId}`);
		const current = store.runs[index]!;
		if (current.revision !== expectedRevision) throw new Error(`RUN_REVISION_CONFLICT:${current.revision}`);
		const nextRun = update(structuredClone(current));
		if (nextRun.id !== current.id || nextRun.revision !== current.revision + 1) throw new Error("INVALID_RUN_UPDATE: id must remain stable and revision must increment once");
		validateRun(nextRun);
		const runs = [...store.runs];
		runs[index] = structuredClone(nextRun);
		const next = { ...store, runs };
		return { store: next, result: nextRun };
	});
}


