/**
 * ITEM-92: what an operation prints to its caller.
 *
 * The domain result (`OperationResult`) keeps `nextDirection`, because the
 * dispatcher reads it. The surfaces (CLI `printJson`, MCP `jsonText`) print this
 * projection instead: the outcome, the new revision, what is pending next and,
 * for a refusal, the command to run. Whoever needs the whole direction asks for
 * it (`get_direction`, `letra direction`).
 */
import type { AgentDirectionSnapshot } from "@letra/types";
import { withSessionExecutor } from "../identity/session-executor.js";
import type { OperationResult } from "./service.js";

/** Longest `pendingAC.description` an operation response carries. */
export const PENDING_AC_DESCRIPTION_LIMIT = 300;

export interface OperationNext {
	stage: string | null;
	pendingAC?: { id: string; description: string };
	run?: { id: string; status: string };
}

/** What changes after an operation: the stage, the pending criterion and the Run. */
export function nextOf(direction: AgentDirectionSnapshot | undefined): OperationNext | undefined {
	if (!direction) return undefined;
	const next: OperationNext = { stage: direction.item?.stage ?? null };
	const pending = direction.pendingAC;
	if (pending) {
		const description = String(pending.description ?? "");
		next.pendingAC = {
			id: pending.id,
			description:
				description.length > PENDING_AC_DESCRIPTION_LIMIT
					? `${description.slice(0, PENDING_AC_DESCRIPTION_LIMIT - 1)}…`
					: description,
		};
	}
	if (direction.run) next.run = { id: direction.run.id, status: direction.run.status };
	return next;
}

/** The domain result of an operation (as opposed to any other JSON a command prints). */
export function isOperationResult(value: unknown): value is OperationResult {
	return (
		typeof value === "object" &&
		value !== null &&
		"auditId" in value &&
		"outcome" in value &&
		("nextDirection" in value || "next" in value)
	);
}

/** The compact response, identical for the CLI and MCP surfaces. */
export function compactOperationResult(result: OperationResult, executorId?: string | null): Record<string, unknown> {
	const next = result.next ?? nextOf(result.nextDirection);
	const compact: Record<string, unknown> = {
		outcome: result.outcome,
		reasonCode: result.reasonCode,
		reason: result.reason,
		auditId: result.auditId,
		beforeRevision: result.beforeRevision,
		afterRevision: result.afterRevision,
	};
	// ITEM-45: an accepted operation carries the next step when the direction
	// it returns has an obvious one; a refusal carries its own command.
	// ITEM-96: a refusal echoes the executor the caller sent, so it is kept as it is; the next step of the
	// direction names the stage's preferred executor, and the session that asked gets its own.
	const nextCommand =
		result.nextCommand ??
		(result.outcome === "accepted"
			? withSessionExecutor(result.nextDirection?.nextCommand, executorId)
			: undefined);
	if (nextCommand !== undefined) compact.nextCommand = nextCommand;
	if (result.humanRequired !== undefined) compact.humanRequired = result.humanRequired;
	if (result.recoveryActions !== undefined) compact.recoveryActions = result.recoveryActions;
	if (next) compact.next = next;
	if (result.validation !== undefined) compact.validation = result.validation;
	if (result.createdItem !== undefined) compact.createdItem = result.createdItem;
	if (result.linkedSpec !== undefined) compact.linkedSpec = result.linkedSpec;
	if (result.work !== undefined) compact.work = result.work;
	if (result.blocked !== undefined) compact.blocked = result.blocked;
	if (result.gateChecks !== undefined) compact.gateChecks = result.gateChecks;
	const summary = result.securitySummary;
	if (summary) {
		compact.securityReview = {
			decision: summary.decision,
			reasonCode: summary.reasonCode,
			findings: summary.findings,
			reportRef: summary.reference,
		};
	}
	return compact;
}

/** The value a surface prints: the compact response for an operation result, anything else untouched. */
export function surfacePayload(value: unknown, executorId?: string | null): unknown {
	return isOperationResult(value) ? compactOperationResult(value, executorId) : value;
}
