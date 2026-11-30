/**
 * ITEM-73 (spec motor-sem-nomes-de-estagio), AC4: the published version is the
 * only source of the workflow definition. The `stages` array copied into
 * `workflow.json` decides nothing; when it no longer says what the published
 * version says, `letra doctor` reports it instead of letting two sources
 * quietly disagree.
 */
import { normalizeStageZone } from "@letra/types";
import { loadWorkflow } from "../commands/flow-init.js";
import { resolveActiveFlow } from "../flow-definition/resolve.js";

export const WORKFLOW_STAGES_DIVERGED = "WORKFLOW_STAGES_DIVERGED";

export interface StageDivergence {
	code: typeof WORKFLOW_STAGES_DIVERGED;
	message: string;
	/** Stage ids that only the copy in workflow.json has. */
	onlyInCopy: string[];
	/** Stage ids that only the published version has. */
	onlyInPublished: string[];
	/** Stage ids both have, with a different zone. */
	zoneDiffers: string[];
	recovery: string;
}

/** The divergence between the copy and the published version, or null when they agree (or there is no published version). */
export function detectStageDivergence(root: string): StageDivergence | null {
	let copy: ReturnType<typeof loadWorkflow> = null;
	let published: ReturnType<typeof resolveActiveFlow>["flow"] | null = null;
	try {
		copy = loadWorkflow(root);
		published = resolveActiveFlow(root).flow ?? null;
	} catch {
		return null;
	}
	if (!copy || !published) return null;
	// A flow resolved from a template (no published version) has no second source to disagree with.
	if (published.source !== "workflow-version") return null;

	const copyZones = new Map(copy.stages.map((stage) => [stage.id, normalizeStageZone(stage.zone)]));
	const publishedZones = new Map(published.stages.map((stage) => [stage.id, normalizeStageZone(stage.zone)]));
	const onlyInCopy = [...copyZones.keys()].filter((id) => !publishedZones.has(id)).sort();
	const onlyInPublished = [...publishedZones.keys()].filter((id) => !copyZones.has(id)).sort();
	const zoneDiffers = [...publishedZones.keys()]
		.filter((id) => copyZones.has(id) && copyZones.get(id) !== publishedZones.get(id))
		.sort();
	if (onlyInCopy.length === 0 && onlyInPublished.length === 0 && zoneDiffers.length === 0) return null;

	const parts = [
		onlyInCopy.length ? `só na cópia: ${onlyInCopy.join(", ")}` : "",
		onlyInPublished.length ? `só na versão publicada: ${onlyInPublished.join(", ")}` : "",
		zoneDiffers.length ? `zona diferente: ${zoneDiffers.join(", ")}` : "",
	].filter(Boolean);
	return {
		code: WORKFLOW_STAGES_DIVERGED,
		message: `Os estágios copiados em workflow.json divergem da versão publicada (${parts.join("; ")}). Só a versão publicada vale; a cópia não decide nada.`,
		onlyInCopy,
		onlyInPublished,
		zoneDiffers,
		recovery: "letra flow workflow publish <workflow-id>  (a cópia é regenerada a partir da versão publicada)",
	};
}
