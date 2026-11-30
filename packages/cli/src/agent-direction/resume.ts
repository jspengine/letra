/**
 * ITEM-48: the state an agent needs to resume work, read-only.
 *
 * Built on `resolveDirection` (one direction per item in progress, the same one
 * `letra direction --item` returns), the workflow item for the handoff and the
 * session log for the last `session_end`. It does not repeat the "current item"
 * heuristic of `letra pulse` and never writes.
 */
import type { AgentDirectionSnapshot } from "@letra/types";
import { loadWorkflow, type Item, type Workflow } from "../commands/flow-init.js";
import { isRunActiveForDirection, readExecutionRuns } from "../execution-runs/store.js";
import { itemsInFinalStage } from "../execution-runs/final-stage.js";
import { resolveActiveFlowFor } from "../flow-definition/resolve.js";
import { withSessionExecutor } from "../identity/session-executor.js";
import { queryLog } from "../session-log.js";
import { resolveWorkspaceRoot } from "../workspace/resolver.js";
import { resolveDirection } from "./service.js";

export const RESUME_MAX_CHARS = 1500;
const HANDOFF_SUMMARY_MAX = 300;

export interface ResumeHandoff {
	from: string;
	to: string;
	summary: string;
	status: string | null;
	timestamp: string;
	expired: boolean;
	/** ITEM-96: the reservation lapsed with nobody holding the item: any eligible actor may claim it. */
	pool: boolean;
}

export interface ResumeItem {
	id: string;
	stage: string;
	roleIds: string[];
	claimedBy: string | null;
	claimExecutorId: string | null;
	claimExpiresAt: string | null;
	pendingAC: { id: string; description: string } | null;
	handoff: ResumeHandoff | null;
	/** `null` when the item waits on a human: there is nothing for the agent to execute. */
	nextCommand: string | null;
	waitingOnHuman: boolean;
	/** The direction of this item could not be resolved; the rest of the report still stands. */
	error?: string;
}

export interface ResumeHuman {
	itemId: string;
	kind: "handoff" | "gate" | "run";
	detail: string;
}

export interface Resume {
	workspace: { root: string; dataPath: string };
	/** ITEM-96: the executor of the session that asked (null for a person at a terminal). */
	executor: string | null;
	inProgress: ResumeItem[];
	human: ResumeHuman[];
	next: { itemId: string; stage: string; description: string } | null;
	lastSession: {
		at: string;
		itemId: string | null;
		summary: string | null;
		next: string | null;
	} | null;
}

function pendingHandoffToHuman(item: Item): boolean {
	const handoff = item.handoff;
	if (!handoff || handoff.to !== "human") return false;
	return handoff.status === undefined || handoff.status === "pending";
}

function clip(value: string, max: number): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function lastActivity(item: Item): number {
	return Math.max(
		...[item.lastHeartbeatAt, item.activityStartedAt, item.claimedAt, item.createdAt].map(
			(value) => {
				const time = value ? Date.parse(value) : Number.NaN;
				return Number.isFinite(time) ? time : 0;
			},
		),
	);
}

/** The next command the direction offers; the field a later direction may carry wins. */
function directionNextCommand(direction: AgentDirectionSnapshot): string | null {
	const declared = (direction as { nextCommand?: unknown }).nextCommand;
	if (typeof declared === "string" && declared) return declared;
	// A stage without commands still has a read-only way forward: ask the direction.
	return (
		direction.commands[0]?.command ??
		(direction.item ? `letra direction --item ${direction.item.id} --json` : null)
	);
}

function humanGateName(root: string, workflow: Workflow, item: Item): string | null {
	try {
		const flow = resolveActiveFlowFor(root, workflow, {
			itemId: item.id,
			workflowVersionId: item.workflowVersionId,
		}).flow;
		const gate = flow?.stages.find((stage) => stage.id === item.stage)?.gate;
		return gate && gate.type === "human" && gate.blocking ? gate.name : null;
	} catch {
		return null;
	}
}

function zoneOf(workflow: Workflow, stageId: string): string | undefined {
	return workflow.stages.find((stage) => stage.id === stageId)?.zone as string | undefined;
}

function nextBacklogItem(workflow: Workflow, taken: ReadonlySet<string>): Resume["next"] {
	const preparation = workflow.stages.filter(
		(stage) => (stage.zone as string | undefined) === "preparation",
	);
	const candidateStages = preparation.length
		? new Set(preparation.map((stage) => stage.id))
		: new Set(
				[...workflow.stages]
					.filter((stage) => (stage.zone as string | undefined) !== "done")
					.sort((a, b) => a.order - b.order)
					.slice(0, 1)
					.map((stage) => stage.id),
			);
	const item = workflow.items.find(
		(candidate) => candidateStages.has(candidate.stage) && !taken.has(candidate.id),
	);
	return item
		? { itemId: item.id, stage: item.stage, description: clip(item.description, 100) }
		: null;
}

export function buildResume(root: string, now = Date.now(), executorId: string | null = null): Resume {
	const workspace = resolveWorkspaceRoot(root);
	const workflow = loadWorkflow(root);
	const result: Resume = {
		workspace: {
			root: workspace.workspaceRoot.replace(/\\/g, "/"),
			dataPath: workspace.workspaceDir.replace(/\\/g, "/"),
		},
		executor: executorId,
		inProgress: [],
		human: [],
		next: null,
		lastSession: null,
	};

	if (workflow) {
		const finished = itemsInFinalStage(root, workflow);
		const runs = readExecutionRuns(root).runs;
		const itemsWithRun = new Set(
			runs
				.filter((run) => isRunActiveForDirection(run, now, finished))
				.map((run) => run.itemId),
		);
		const inProgress = workflow.items
			.filter((item) => !finished.has(item.id))
			.filter((item) => {
				const claimActive =
					item.claimedBy !== undefined && Date.parse(item.claimExpiresAt ?? "") > now;
				return itemsWithRun.has(item.id) || claimActive;
			})
			.sort((a, b) => lastActivity(b) - lastActivity(a));

		for (const item of inProgress) {
			let direction: AgentDirectionSnapshot;
			try {
				direction = resolveDirection(root, { itemId: item.id });
			} catch (error) {
				result.inProgress.push({
					id: item.id,
					stage: item.stage,
					roleIds: [],
					claimedBy: item.claimedBy ?? null,
					claimExecutorId: item.claimExecutorId ?? null,
					claimExpiresAt: item.claimExpiresAt ?? null,
					pendingAC: null,
					handoff: null,
					nextCommand: null,
					waitingOnHuman: false,
					error: clip(error instanceof Error ? error.message : String(error), 120),
				});
				continue;
			}
			const snapshotItem = direction.item;
			if (!snapshotItem) continue;
			const waitingOnHuman =
				pendingHandoffToHuman(item) || direction.run?.status === "waiting-human";
			const handoffExpired =
				item.handoff !== undefined &&
				(item.handoff.status === undefined || item.handoff.status === "pending") &&
				Date.parse(item.handoff.expiresAt) < now;
			const handoff = item.handoff
				? {
						from: item.handoff.from,
						to: item.handoff.to,
						summary: clip(item.handoff.summary ?? "", HANDOFF_SUMMARY_MAX),
						status: item.handoff.status ?? null,
						timestamp: item.handoff.timestamp,
						expired: handoffExpired,
							pool: handoffExpired && !item.claimedBy && !item.handoff.to.startsWith("human"),
					}
				: null;
			result.inProgress.push({
				id: snapshotItem.id,
				stage: snapshotItem.stage,
				roleIds: direction.roleIds,
				claimedBy: snapshotItem.claimedBy ?? null,
				claimExecutorId: snapshotItem.claimExecutorId ?? null,
				claimExpiresAt: snapshotItem.claimExpiresAt ?? null,
				pendingAC: direction.pendingAC,
				handoff,
				nextCommand: waitingOnHuman ? null : withSessionExecutor(directionNextCommand(direction), executorId),
				waitingOnHuman,
			});
			const gate = humanGateName(root, workflow, item);
			if (gate) result.human.push({ itemId: item.id, kind: "gate", detail: `gate ${gate}` });
			if (direction.run?.status === "waiting-human")
				result.human.push({ itemId: item.id, kind: "run", detail: "Run aguarda decisão" });
		}

		for (const item of workflow.items) {
			if (finished.has(item.id) || !pendingHandoffToHuman(item) || !item.handoff) continue;
			result.human.push({
				itemId: item.id,
				kind: "handoff",
				detail: `handoff de ${item.handoff.from}: ${clip(item.handoff.summary ?? "", 120)}`,
			});
		}

		if (result.inProgress.length === 0) {
			const humanItems = new Set(result.human.map((entry) => entry.itemId));
			const next = nextBacklogItem(workflow, humanItems);
			result.next = next && zoneOf(workflow, next.stage) !== "done" ? next : null;
		}
	}

	const sessionEnd = queryLog(root, { action: "session_end", limit: 1 })[0];
	if (sessionEnd) {
		const text = (value: unknown) =>
			typeof value === "string" && value.trim() ? clip(value, 200) : null;
		result.lastSession = {
			at: sessionEnd.timestamp,
			itemId: sessionEnd.itemId,
			summary: text(sessionEnd.details.summary),
			next: text(sessionEnd.details.next),
		};
	}
	return result;
}

interface RenderLimits {
	summaryMax: number;
	maxItems: number;
	maxHuman: number;
}

function renderWith(resume: Resume, limits: RenderLimits): string {
	const lines = [
		`Letra resume — ${resume.workspace.root}`,
		`Dados: ${resume.workspace.dataPath}`,
	];
	if (resume.executor) lines.push(`Executor: ${resume.executor}`);
	if (resume.inProgress.length === 0) {
		lines.push(
			resume.next
				? `Nada em andamento. Próximo do backlog: ${resume.next.itemId} (${resume.next.stage}) ${resume.next.description}`
				: "Nada em andamento e sem item no backlog.",
		);
	} else {
		lines.push(`Em andamento (${resume.inProgress.length}, mais recente primeiro):`);
		for (const item of resume.inProgress.slice(0, limits.maxItems)) {
			const claim = item.claimedBy
				? `claim ${item.claimExecutorId ?? item.claimedBy} até ${item.claimExpiresAt ?? "?"}`
				: "sem claim";
			lines.push(
				`- ${item.id} ${item.stage} | papel ${item.roleIds.join(",") || "-"} | ${claim}`,
			);
			if (item.pendingAC)
				lines.push(
					`  AC pendente: ${item.pendingAC.id} ${clip(item.pendingAC.description, 80)}`,
				);
			if (item.handoff) {
				const state = item.handoff.pool ? "venceu sem claim: no pool" : item.handoff.expired ? "vencido" : (item.handoff.status ?? "?");
				const summary =
					limits.summaryMax > 0
						? `: ${clip(item.handoff.summary, limits.summaryMax)}`
						: "";
				lines.push(
					`  Handoff ${item.handoff.from}->${item.handoff.to} (${state}, ${item.handoff.timestamp})${summary}`,
				);
			}
			if (item.error) lines.push(`  Direção indisponível: ${item.error}`);
			else
				lines.push(
					item.nextCommand
						? `  Próximo: ${item.nextCommand}`
						: "  Próximo: aguarda humano",
				);
		}
		const hidden = resume.inProgress.length - limits.maxItems;
		if (hidden > 0) lines.push(`+${hidden} item(ns) em andamento (use --json)`);
	}
	if (resume.human.length > 0) {
		lines.push("Depende de humano:");
		for (const entry of resume.human.slice(0, limits.maxHuman))
			lines.push(`- ${entry.itemId} ${clip(entry.detail, limits.summaryMax > 0 ? 140 : 60)}`);
		const hidden = resume.human.length - limits.maxHuman;
		if (hidden > 0) lines.push(`+${hidden} (use --json)`);
	}
	if (resume.lastSession) {
		const parts = [`Última sessão ${resume.lastSession.at}`];
		if (resume.lastSession.itemId) parts.push(resume.lastSession.itemId);
		lines.push(parts.join(" "));
		if (resume.lastSession.summary) lines.push(`  Resumo: ${resume.lastSession.summary}`);
		if (resume.lastSession.next) lines.push(`  Próximo: ${resume.lastSession.next}`);
	}
	return lines.join("\n");
}

/** Plain-text report of at most RESUME_MAX_CHARS; it sheds detail before it overruns. */
export function renderResume(resume: Resume): string {
	for (const summaryMax of [HANDOFF_SUMMARY_MAX, 160, 80, 0]) {
		for (let maxItems = Math.max(resume.inProgress.length, 1); maxItems >= 1; maxItems--) {
			for (const maxHuman of [Math.max(resume.human.length, 1), 3, 1]) {
				const text = renderWith(resume, { summaryMax, maxItems, maxHuman });
				if (text.length <= RESUME_MAX_CHARS) return text;
			}
		}
	}
	return `${renderWith(resume, { summaryMax: 0, maxItems: 1, maxHuman: 1 }).slice(0, RESUME_MAX_CHARS - 1)}…`;
}
