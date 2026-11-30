/**
 * ITEM-46 / ITEM-89: the lean form of a direction.
 *
 * The domain keeps returning the full snapshot (operations read it, and the
 * revision is sealed over all of it). The surfaces print this projection by
 * default: what an agent needs to act, with the static parts of the flow by
 * reference and hash. The `revision` is the full direction's, unchanged, so
 * everything that compares revisions keeps working.
 */
import { type NextWorkHint, nextWorkHint } from "../work-queue/hint.js";
import { createHash } from "node:crypto";
import type { AgentDirectionSnapshot } from "@letra/types";
import { readExecutionRuns } from "../execution-runs/store.js";

/** Longest candidate list the lean assignment carries. */
export const MAX_LEAN_CANDIDATES = 5;

/** `load_reference` ids of the static parts of a direction. */
export const STATIC_REFS = {
	operations: "flow-operations",
	gates: "flow-gates",
	references: "flow-references",
} as const;
export type StaticKey = keyof typeof STATIC_REFS;

export interface StaticContent {
	content: string;
	sha256: string;
}

/**
 * The content behind a static reference. Operations lose the `command`
 * they may carry: it is built for the current item and revision, so keeping
 * it would make the hash change with the item and not with the flow. The
 * hash is over exactly the string `load_reference` returns.
 */
export function staticContent(direction: AgentDirectionSnapshot, key: StaticKey): StaticContent {
	const value =
		key === "operations"
			? (direction.operations ?? []).map(({ command: _command, ...operation }) => operation)
			: key === "gates"
				? (direction.gates ?? [])
				: {
						references: direction.references ?? [],
						governanceReferences: direction.governanceReferences ?? [],
					};
	const content = JSON.stringify(value);
	return { content, sha256: createHash("sha256").update(content).digest("hex") };
}

/** The static key a `load_reference` id names, if it names one. */
export function staticKeyOf(id: string): StaticKey | null {
	return (Object.keys(STATIC_REFS) as StaticKey[]).find((key) => STATIC_REFS[key] === id) ?? null;
}

function selectionCommand(root: string, candidates: string[]): string {
	const runs = readExecutionRuns(root).runs;
	const itemId = candidates
		.map((id) => runs.find((run) => run.id === id)?.itemId)
		.find((id) => id);
	return `letra direction --item ${itemId ?? "<ITEM-ID>"} --json`;
}

function leanAssignment(
	root: string,
	assignment: NonNullable<AgentDirectionSnapshot["assignment"]>,
) {
	if (assignment.status !== "selection-required") {
		const { candidateRunIds: _candidates, ...rest } = assignment;
		return rest;
	}
	const candidates = assignment.candidateRunIds ?? [];
	return {
		...assignment,
		candidateRunIds: candidates.slice(0, MAX_LEAN_CANDIDATES),
		candidateCount: candidates.length,
		nextCommand: selectionCommand(root, candidates),
	};
}

/** Null fields say nothing: a reader treats a missing one the same way. */
function withoutNulls<T extends Record<string, unknown>>(value: T): Partial<T> {
	return Object.fromEntries(
		Object.entries(value).filter(([, field]) => field !== null && field !== undefined),
	) as Partial<T>;
}

/** Item fields only the harness reads (claim bookkeeping) or that the item's own Run/source repeat. */
const ITEM_HARNESS_FIELDS = [
	"claimedAt",
	"claimRevision",
	"claimTtlMinutes",
	"workflowVersionId",
	"workflowVersionNumber",
] as const;
/** Lists that say "nothing" by being absent, so the lean form does not spend characters on them. */
const OMIT_WHEN_EMPTY = [
	"roleIds",
	"allowedStageIds",
	"commands",
	"prohibitions",
	"requiredEvidence",
	"nextActions",
] as const;

function nextWorkField(root: string, executor?: string): { nextWork?: NextWorkHint } {
	const hint = nextWorkHint(root, executor);
	return hint ? { nextWork: hint } : {};
}

function leanItem(item: NonNullable<AgentDirectionSnapshot["item"]>) {
	const copy: Record<string, unknown> = { ...item };
	for (const field of ITEM_HARNESS_FIELDS) delete copy[field];
	return withoutNulls(copy);
}

/**
 * Projects a direction (full, or full plus CLI `scope`) onto the lean form.
 * Mode and warnings stay: they are the channel's, not the revision's.
 */
export function leanDirection<T extends AgentDirectionSnapshot>(direction: T, root: string) {
	const {
		operations: _operations,
		gates: _gates,
		references: _references,
		governanceReferences: _governance,
		source,
		item,
		assignment,
		run,
		...rest
	} = direction;
	const staticRefs = (key: StaticKey) => ({
		ref: STATIC_REFS[key],
		sha256: staticContent(direction, key).sha256,
	});
	const lean = {
		...rest,
		source: withoutNulls({ workflowVersionNumber: source.workflowVersionNumber }),
		item: item ? leanItem(item) : item,
		...(run
			? {
					run: {
						id: run.id,
						itemId: run.itemId,
						executorId: run.executorId,
						status: run.status,
					},
				}
			: {}),
		...(assignment ? { assignment: leanAssignment(root, assignment) } : {}),
		// ITEM-71 AC8: with no item selected, say where the next work is. Not part of the revision.
		...(item ? {} : nextWorkField(root, (direction as { executor?: string }).executor)),
		static: {
			operations: staticRefs("operations"),
			gates: staticRefs("gates"),
			references: staticRefs("references"),
		},
	};
	const compact = Object.fromEntries(
		Object.entries(lean).filter(([key, value]) => {
			if (key === "objective") return value !== null;
			if ((OMIT_WHEN_EMPTY as readonly string[]).includes(key))
				return !(Array.isArray(value) && value.length === 0);
			return true;
		}),
	);
	return compact as unknown as Omit<
		T,
		| "operations"
		| "gates"
		| "references"
		| "governanceReferences"
		| "source"
		| "item"
		| "assignment"
		| "run"
	> & {
		run?: { id: string; itemId: string; executorId: string; status: string };
		source: { workflowVersionNumber?: number };
		item: T["item"];
		assignment?: Record<string, unknown> & {
			status: string;
			runId?: string;
			candidateRunIds?: string[];
			candidateCount?: number;
			nextCommand?: string;
		};
		static: Record<StaticKey, { ref: string; sha256: string }>;
		nextWork?: NextWorkHint;
	};
}
