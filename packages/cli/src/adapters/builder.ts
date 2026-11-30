import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadHealthRecord } from "../health-record.js";
import type {
	GenerateOptions,
	HarnessItem,
	HarnessSnapshot,
	HandoffStep,
	HarnessDirectionData,
	HarnessDirectionActivity,
} from "./types.js";
import type {
	StagePhases,
	StageDef,
	ActivityCommandHint,
	ActivityActionHint,
} from "../harness/types.js";
import { loadHarness, resolveHarnessRoot, DEFAULT_HARNESS_VERSION } from "../harness/loader.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { getLetraDir } from "./../workspace/resolver.js";
import { queryLog } from "../session-log.js";
import { resolveAgentDirection } from "../agent-direction/service.js";
import { hasSubstantiveContent } from "../workspace/substantive.js";

function countACs(
	stateDir: string,
	specName: string | null,
): { pending: number; total: number; pendingIds: string[] } {
	if (!specName) return { pending: 0, total: 0, pendingIds: [] };
	let specDir = join(stateDir, "specs", specName);
	if (!existsSync(specDir)) {
		const legacyDir = join(getLetraDir(stateDir), "specs", specName);
		if (!existsSync(legacyDir)) return { pending: 0, total: 0, pendingIds: [] };
		specDir = legacyDir;
	}

	let content = "";
	const acceptancePath = join(specDir, "acceptance.md");
	const specPath = join(specDir, "spec.md");
	if (existsSync(acceptancePath)) {
		content = readFileSync(acceptancePath, "utf-8");
	} else if (existsSync(specPath)) {
		content = readFileSync(specPath, "utf-8");
		const acMatch = content.match(/## Acceptance Criteria\s+([\s\S]*?)(?=\n## |\n*$)/);
		if (acMatch) content = acMatch[1];
		else return { pending: 0, total: 0, pendingIds: [] };
	} else {
		return { pending: 0, total: 0, pendingIds: [] };
	}

	const total = (content.match(/- \[.?] \*\*AC/g) || []).length;
	const pending = (content.match(/- \[ ] \*\*AC/g) || []).length;
	const pendingIds = [...content.matchAll(/-\s\[ \]\s\*\*([^*]+)\*\*/g)].map((m) => m[1]);
	return { pending, total, pendingIds };
}

/** Reads that every agent turn writes say nothing about what the last session did. */
const READ_NOISE = new Set(["agent_direction_read", "constitution_read"]);

/** ITEM-48: the last session comes from the daily JSONL files (and the legacy file), newest first. */
function loadLastSession(stateDir: string): { lastDate: string; actionsSummary: string } | null {
	try {
		const entries = queryLog(stateDir, { limit: 40 })
			.filter((entry) => !READ_NOISE.has(entry.action))
			.slice(0, 5);
		const lastEntry = entries[0];
		if (!lastEntry) return null;
		return {
			lastDate: new Date(lastEntry.timestamp).toLocaleString("pt-BR"),
			actionsSummary: entries
				.map((e) => `${e.action}: ${e.description?.slice(0, 50)}`)
				.join("\n  • "),
		};
	} catch {
		return null;
	}
}

function loadHarnessDirection(root: string, activeStageId: string): HarnessDirectionData | null {
	const workflow = loadWorkflow(root);
	if (!workflow) return null;
	const version = workflow.harnessVersion ?? DEFAULT_HARNESS_VERSION;
	const harnessRoot = resolveHarnessRoot(root, version);
	const harness = loadHarness(harnessRoot);
	if (!harness) return null;
	const templateId = workflow.template ?? "flow-main";
	const flow = harness.flows?.[templateId];
	if (!flow) return null;
	const stageDef = flow.stages?.find((s: StageDef) => s.id === activeStageId);
	if (!stageDef) return null;

	const activities: HarnessDirectionActivity[] = [];
	const activityConfig = stageDef.activity;
	if (activityConfig) {
		const kinds = ["design", "implement", "review", "diagnose", "gate"] as const;
		for (const kind of kinds) {
			const hint = activityConfig[kind];
			if (!hint) continue;
			activities.push({
				kind,
				objective: hint.objective,
				mustNotDo: hint.mustNotDo,
				commands: hint.commands?.map((c: ActivityCommandHint) => ({
					command: c.command ?? "",
					label: c.label ?? "",
					description: c.description,
				})),
				nextActions: hint.nextActions?.map((a: ActivityActionHint) => ({
					label: a.label ?? "",
					description: a.description ?? "",
				})),
			});
		}
	}

	return {
		harnessVersion: version,
		roleIds: stageDef.agents ?? [],
		activities,
	};
}

export function buildHarnessSnapshot(root: string, options: GenerateOptions): HarnessSnapshot {
	const snapshot = buildSnapshotBase(root, options);
	const stateDir = options.workspaceDir !== undefined ? (options.workspaceDir ?? root) : root;
	const dotLetra = options.workspaceDir !== undefined ? stateDir : getLetraDir(stateDir);
	const emptyReferences = (["constitution", "context"] as const).filter(
		(name) => !hasSubstantiveContent(join(dotLetra, `${name}.md`)),
	);
	return emptyReferences.length > 0 ? { ...snapshot, emptyReferences } : snapshot;
}

function buildSnapshotBase(root: string, options: GenerateOptions): HarnessSnapshot {
	const isWorkspace = options.workspaceDir !== undefined;
	const stateDir = isWorkspace ? (options.workspaceDir ?? root) : root;
	const dotLetra = isWorkspace ? stateDir : getLetraDir(stateDir);
	const buildReferenceLinks = (specName: string | null): HarnessSnapshot["referenceLinks"] => ({
		context: pathToFileURL(join(dotLetra, "context.md")).href,
		constitution: pathToFileURL(join(dotLetra, "constitution.md")).href,
		glossary: pathToFileURL(join(dotLetra, "glossary.md")).href,
		constraints: pathToFileURL(join(dotLetra, "constraints.md")).href,
		spec: specName ? pathToFileURL(join(dotLetra, "specs", specName, "spec.md")).href : null,
		workflow: pathToFileURL(join(dotLetra, "workflow.json")).href,
	});

	if (!options.workflow || !options.activeStageId) {
		return {
			direction: resolveAgentDirection(root),
			workflowName: "letra",
			hasWorkflow: false,
			items: [],
			primaryItemId: null,
			specName: null,
			specPath: null,
			referenceLinks: buildReferenceLinks(null),
			pendingACs: 0,
			totalACs: 0,
		};
	}

	const { workflow, activeStageId } = options;
	const stage = workflow.stages.find((s) => s.id === activeStageId);
	const stageItems = workflow.items.filter((item) => item.stage === activeStageId);

	let nextStage: { id: string; name: string } | undefined;
	if (stage) {
		const hasOrder = workflow.stages.some((s) => s.order !== undefined);
		const sorted = hasOrder
			? [...workflow.stages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
			: workflow.stages;
		const currentIdx = sorted.findIndex((s) => s.id === stage.id);
		if (currentIdx >= 0 && currentIdx < sorted.length - 1) {
			const ns = sorted[currentIdx + 1];
			nextStage = { id: ns.id, name: ns.name };
		}
	}

	// The adapter never infers an assignment: without an explicit primary item
	// in the active stage, it shows no current item and agents must ask the
	// live direction. Falling back to the first stage item made generated
	// adapters point at the wrong item.
	let primaryItemId: string | null = null;
	if (options.primaryItemId && stageItems.some((item) => item.id === options.primaryItemId)) {
		primaryItemId = options.primaryItemId;
	}

	const items: HarnessItem[] = stageItems.map((item) => ({
		id: item.id,
		description: item.description,
		spec: item.spec,
		claimedBy: item.claimedBy,
		claimedAt: item.claimedAt,
	}));

	let specName: string | null = null;
	let specPath: string | null = null;

	const primaryItem = items.find((i) => i.id === primaryItemId);
	if (primaryItem?.spec) {
		specName = primaryItem.spec;
		specPath = `specs/${primaryItem.spec}/`;
	}

	const acCounts = countACs(dotLetra, specName);
	const lastSession = loadLastSession(dotLetra);

	const healthRecord = loadHealthRecord(root);
	const novoAlerts = healthRecord.entries
		.filter((e) => e.status === "novo")
		.slice(0, 5)
		.map((e) => ({
			id: e.id,
			severity: e.severity,
			title: e.title,
			source: e.source,
			detectedAt: e.detectedAt,
		}));

	const totalNovo = healthRecord.entries.filter((e) => e.status === "novo").length;

	// Look up current phase for primary item from stage phases definition
	let currentPhase: HarnessSnapshot["currentPhase"];
	if (primaryItemId && stage) {
		const primaryItemData = workflow.items.find((i) => i.id === primaryItemId);
		const phaseId = primaryItemData?.currentPhase;
		if (phaseId) {
			const stagePhases = (stage as { phases?: StagePhases }).phases ?? null;
			if (stagePhases?.states?.[phaseId]) {
				const phaseDef = stagePhases.states[phaseId];
				currentPhase = {
					id: phaseDef.id,
					label: phaseDef.label,
					description: phaseDef.description,
					harness: phaseDef.harness,
				};
			}
		}
	}

	// Build handoff data
	let handoff: HarnessSnapshot["handoff"];
	if (primaryItemId) {
		const rawHandoff = (workflow as Record<string, unknown>).handoff as
			| Record<string, unknown>
			| boolean
			| undefined;
		const handoffEnabled =
			rawHandoff === false
				? false
				: (rawHandoff as Record<string, unknown>)?.enabled !== false;
		if (handoffEnabled) {
			const defaultSteps: HandoffStep[] = [
				{
					command: "letra validate",
					label: "validate",
					recovery: "letra diagnose — encontrar e corrigir problemas",
				},
				{
					command: "letra pulse",
					label: "pulse",
					recovery: "letra health — checar alertas ativos",
				},
				{
					command: `letra flow move ${primaryItemId} --to ${nextStage?.id || "proximo_estagio"}`,
					label: "flow move",
					recovery: "letra validate — verificar ACs pendentes",
				},
				{
					command: "npm run build",
					label: "build",
					recovery: "corrija erros de compilação",
				},
			];

			const skipSteps: string[] = Array.isArray(
				(rawHandoff as Record<string, unknown>)?.skipSteps,
			)
				? ((rawHandoff as Record<string, unknown>).skipSteps as string[])
				: [];
			const customSteps: HandoffStep[] = Array.isArray(
				(rawHandoff as Record<string, unknown>)?.customSteps,
			)
				? ((rawHandoff as Record<string, unknown>).customSteps as HandoffStep[])
				: [];

			const filtered = defaultSteps.filter((s) => !skipSteps.includes(s.label));
			const steps = [...filtered, ...customSteps];

			handoff = {
				steps,
				primaryItemId,
				nextStageName: nextStage?.name,
			};
		}
	}

	const pendingACIds = acCounts.pendingIds;
	const harnessDirection = loadHarnessDirection(root, activeStageId) ?? undefined;
	if (harnessDirection && pendingACIds.length > 0) {
		harnessDirection.pendingACIds = pendingACIds;
	}
	if (harnessDirection && primaryItemId) {
		harnessDirection.primaryItemId = primaryItemId;
	}

	return {
		direction: resolveAgentDirection(root),
		workflowName: workflow.name,
		hasWorkflow: true,
		activeStage: stage
			? { id: stage.id, name: stage.name }
			: { id: activeStageId, name: activeStageId },
		nextStage,
		items,
		primaryItemId,
		specName,
		specPath,
		referenceLinks: buildReferenceLinks(specName),
		pendingACs: acCounts.pending,
		totalACs: acCounts.total,
		lastSession,
		alerts:
			novoAlerts.length > 0
				? [
						...novoAlerts,
						...(totalNovo > 5
							? [
									{
										id: "...",
										severity: "",
										title: `e mais ${totalNovo - 5} alertas`,
										source: "",
										detectedAt: "",
									},
								]
							: []),
					]
				: undefined,
		currentPhase,
		handoff,
		harnessDirection,
	};
}
