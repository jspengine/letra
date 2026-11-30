/**
 * ITEM-73 (spec motor-sem-nomes-de-estagio): what kind of stage this is, from
 * what the workflow declares and never from the stage's id or name.
 *
 * - the end of the flow is the zone `done` (or a stage declared `final`);
 * - preparation is the zone `preparation`; a stage with no zone at all is read
 *   as the entry of the flow when it is the first by order (the legacy shape);
 * - the stage "before done", where work waits to be accepted, is the last stage
 *   of the zone `flow`.
 *
 * Renaming a stage, or adding one, changes none of these answers.
 */
import { normalizeStageZone } from "@letra/types";

export interface StageKind {
	id: string;
	zone?: string;
	order?: number;
	final?: boolean;
}

/** The stage ends the flow: its zone is `done`, or it is declared final. */
export function isDoneStage(stage: StageKind | null | undefined): boolean {
	return !!stage && (normalizeStageZone(stage.zone) === "done" || stage.final === true);
}

/** The first stage by `order` (the entry of the flow). */
export function entryStage<T extends StageKind>(stages: readonly T[]): T | undefined {
	return [...stages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
}

/**
 * The stage is where work is prepared. A declared zone decides; a stage with no
 * zone is preparation only when it is the entry of the flow.
 */
export function isPreparationStage(stage: StageKind | null | undefined, stages: readonly StageKind[]): boolean {
	if (!stage) return false;
	const zone = normalizeStageZone(stage.zone);
	if (zone !== undefined) return zone === "preparation";
	return entryStage(stages)?.id === stage.id;
}

/** The last stage of the zone `flow` by order: where work waits to be accepted before the end. */
export function lastFlowStage<T extends StageKind>(stages: readonly T[]): T | undefined {
	const inFlow = stages.filter((stage) => normalizeStageZone(stage.zone) === "flow");
	return [...inFlow].sort((a, b) => (b.order ?? 0) - (a.order ?? 0))[0];
}
