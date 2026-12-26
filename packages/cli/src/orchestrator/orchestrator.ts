import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Item, Workflow } from "../commands/flow-init.js";
import type {
	HandoffPayload,
	ExecutorConfig,
	HeartbeatInfo,
	HarnessManifest,
} from "../harness/types.js";
import type { HandoffEventPayload } from "../flow-serve/events.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { logEntry } from "../session-log.js";
import { GateChecker } from "../harness/gate-checker.js";
import { resolveDirection } from "../agent-direction/service.js";
import { loadHarness, resolveHarnessRoot, DEFAULT_HARNESS_VERSION } from "../harness/loader.js";
import { getLetraDir } from "../workspace/resolver.js";
import {
	CanonicalOrchestratorGateway,
	DEFAULT_ORCHESTRATOR_LEASE_MS,
	claimLeaseExpiry,
	type OrchestratorGateway,
} from "../domain-operations/orchestrator-gateway.js";

const DEFAULT_HEARTBEAT_TIMEOUT = 60_000;
const RECLAIM_INTERVAL = 60_000;

/**
 * ITEM-140 AC6: the orchestrator keeps no state of its own. The claim of an
 * item, its lease and its pending handoff live in the item, in the store, and
 * are read with loadWorkflow and written through the gateway. The former
 * `locks/<item>.lock` and `handoffs/<item>.json` files were a second record
 * that could disagree with the store (a lock left behind by a claim the store
 * refused); they are no longer read or written.
 */

export interface OrchestratorConfig {
	root: string;
	heartbeatInterval?: number;
	heartbeatTimeout?: number;
	maxExecutionTime?: number;
	reclaimInterval?: number;
	onHandoffEvent?: (payload: HandoffEventPayload) => void;
	/** Compatibility mutations are routed through the canonical gateway. */
	gateway?: OrchestratorGateway;
}

export class Orchestrator {
	private readonly root: string;
	private readonly gateChecker: GateChecker;
	private readonly manifest: HarnessManifest | null;
	private readonly executors: Map<string, ExecutorConfig> = new Map();
	private readonly heartbeats: Map<string, HeartbeatInfo> = new Map();
	private readonly stageExecutorPreferences: Map<string, string[]> = new Map();
	private readonly onHandoffEvent?: (payload: HandoffEventPayload) => void;
	private readonly gateway: OrchestratorGateway;
	private reclaimTimer: ReturnType<typeof setInterval> | null = null;

	constructor(config: OrchestratorConfig) {
		this.root = config.root;
		this.manifest = loadHarness(resolveHarnessRoot(config.root, DEFAULT_HARNESS_VERSION));
		this.gateChecker = new GateChecker(config.root, this.manifest ?? undefined);
		this.onHandoffEvent = config.onHandoffEvent;
		this.gateway = config.gateway ?? new CanonicalOrchestratorGateway();
	}

	registerExecutor(executor: ExecutorConfig): void {
		this.executors.set(executor.id, executor);
		this.heartbeats.set(executor.id, {
			executorId: executor.id,
			lastHeartbeat: new Date().toISOString(),
			isOnline: true,
		});
	}

	registerFromManifest(): void {
		if (!this.manifest?.executors) return;
		for (const entry of this.manifest.executors.executors) {
			this.registerExecutor({
				id: entry.id,
				label: entry.label,
				capabilities: entry.capabilities,
				notification: entry.notification,
				heartbeat: entry.heartbeat,
				maxExecutionTime: entry.maxExecutionTime,
				priority: entry.priority,
			});
		}
		for (const [stageId, prefs] of Object.entries(
			this.manifest.executors.stageExecutorPreferences,
		)) {
			this.stageExecutorPreferences.set(stageId, prefs);
		}
	}

	getManifest(): HarnessManifest | null {
		return this.manifest;
	}

	detectPendingHandoff(agentId: string): { item: Item; handoff: HandoffPayload } | null {
		const workflow = loadWorkflow(this.root);
		if (!workflow) return null;

		for (const item of workflow.items) {
			if (item.handoff && item.handoff.to === agentId) {
				if (new Date(item.handoff.expiresAt) < new Date()) {
					continue;
				}
				return {
					item,
					handoff: {
						itemId: item.id,
						from: item.handoff.from,
						to: item.handoff.to,
						summary: item.handoff.summary,
						evidence: item.handoff.evidence,
						timestamp: item.handoff.timestamp,
						expiresAt: item.handoff.expiresAt,
						executorId: item.handoff.executorId,
					},
				};
			}
		}
		return null;
	}

	async emitHandoff(
		payload: HandoffPayload,
	): Promise<{ success: boolean; reason?: string; reasonCode?: string }> {
		const workflow = loadWorkflow(this.root);
		if (!workflow) {
			return { success: false, reason: "No workflow found" };
		}

		const item = workflow.items.find((i) => i.id === payload.itemId);
		if (!item) {
			return { success: false, reason: `Item ${payload.itemId} not found` };
		}

		const stage = workflow.stages.find((s) => s.id === item.stage);
		if (!stage) {
			return { success: false, reason: `Stage ${item.stage} not found` };
		}

		const currentStage = workflow.stages.find((s) => s.id === item.stage);
		// ITEM-172: the item's version may declare a gate the live workflow does not carry.
		const exitGate = this.gateChecker.stageGateId(item) ?? currentStage?.gate;
		if (exitGate) {
			const gateResult = this.gateChecker.checkHandoffAllowed(exitGate, item);
			if (!gateResult.allowed) {
				return {
					success: false,
					reason: gateResult.reason,
					reasonCode: gateResult.reasonCode,
				};
			}
		}

		const persisted = await this.gateway.emitHandoff(this.root, payload);
		if (!persisted.ok) return { success: false, reason: persisted.reason };

		if (this.onHandoffEvent) {
			this.onHandoffEvent({
				itemId: payload.itemId,
				from: payload.from,
				to: payload.to,
				summary: payload.summary,
				evidence: payload.evidence,
				executorId: payload.executorId,
				timestamp: payload.timestamp,
				expiresAt: payload.expiresAt,
				action: "emitted",
			});
		}

		return { success: true };
	}

	async autoClaim(
		itemId: string,
		executorId: string,
		agentId: string,
	): Promise<{ success: boolean; reason?: string }> {
		const workflow = loadWorkflow(this.root);
		if (!workflow) {
			return { success: false, reason: "No workflow found" };
		}

		const item = workflow.items.find((i) => i.id === itemId);
		if (!item) {
			return { success: false, reason: `Item ${itemId} not found` };
		}

		// The holder check, the handoff check and the write happen in the store,
		// under its lock: a refused claim leaves nothing behind.
		const executorConfig = this.executors.get(executorId);
		const leaseMs = executorConfig?.maxExecutionTime
			? executorConfig.maxExecutionTime * 1000
			: DEFAULT_ORCHESTRATOR_LEASE_MS;
		const persisted = await this.gateway.claim(this.root, {
			itemId,
			executorId,
			agentId,
			leaseMs,
		});
		if (!persisted.ok) return { success: false, reason: persisted.reason };
		const handoffData = persisted.handoff;

		if (this.onHandoffEvent && handoffData) {
			this.onHandoffEvent({
				itemId,
				from: handoffData.from,
				to: handoffData.to,
				summary: handoffData.summary,
				evidence: handoffData.evidence || [],
				executorId: handoffData.executorId,
				timestamp: handoffData.timestamp,
				expiresAt: handoffData.expiresAt,
				action: "claimed",
			});
		}

		return { success: true };
	}

	buildContext(itemId: string, agentId: string): Record<string, unknown> | null {
		const workflow = loadWorkflow(this.root);
		if (!workflow) return null;

		const item = workflow.items.find((i) => i.id === itemId);
		if (!item) return null;

		const snapshot = resolveDirection(this.root, { itemId });
		let specContent: string | null = null;
		if (item.spec) {
			const specPath = join(getLetraDir(this.root), "specs", item.spec, "spec.md");
			if (existsSync(specPath)) {
				specContent = readFileSync(specPath, "utf-8");
			}
		}

		let promptTemplate: string | null = null;
		if (this.manifest) {
			const stage = workflow.stages.find((s) => s.id === item.stage);
			if (stage) {
				for (const flowId of Object.keys(this.manifest.flows)) {
					const flow = this.manifest.flows[flowId];
					const flowStage = flow.stages.find((s) => s.id === stage.id);
					if (flowStage) {
						for (const roleId of flowStage.agents) {
							const role = this.manifest.roles[roleId];
							if (role?.promptTemplate) {
								promptTemplate = role.promptTemplate;
								break;
							}
						}
						break;
					}
				}
			}
		}

		return {
			itemId: item.id,
			item,
			agent: agentId,
			stage: item.stage,
			spec: specContent,
			snapshot,
			promptTemplate,
			commands: snapshot?.commands?.map((c) => c.command) || [],
			prohibitions: snapshot?.prohibitions || [],
		};
	}

	heartbeat(executorId: string): void {
		this.heartbeats.set(executorId, {
			executorId,
			lastHeartbeat: new Date().toISOString(),
			isOnline: true,
		});
	}

	async reclaimStaleItems(): Promise<string[]> {
		const workflow = loadWorkflow(this.root);
		if (!workflow) return [];

		const reclaimed: string[] = [];
		const now = Date.now();

		for (const item of workflow.items) {
			// Only the orchestrator's own claims: a claim of the domain operations
			// carries claimExecutorId and is recovered by the reclaim operation.
			if (!item.claimedBy || item.claimExecutorId) continue;
			if (now >= claimLeaseExpiry(item)) reclaimed.push(item.id);
		}

		for (const [executorId, heartbeat] of this.heartbeats) {
			const executor = this.executors.get(executorId);
			if (executor?.heartbeat) {
				const lastBeat = new Date(heartbeat.lastHeartbeat).getTime();
				const beatAge = now - lastBeat;
				if (beatAge > DEFAULT_HEARTBEAT_TIMEOUT) {
					this.heartbeats.set(executorId, {
						...heartbeat,
						isOnline: false,
					});
				}
			}
		}

		if (reclaimed.length > 0) {
			const persisted = await this.gateway.reclaim(this.root, reclaimed);
			if (!persisted.ok) return [];
		}

		return reclaimed;
	}

	startReclaimTimer(): void {
		if (this.reclaimTimer) return;
		this.reclaimTimer = setInterval(() => {
			// The timer cannot await; a failed reclaim is retried on the next tick.
			void this.reclaimStaleItems().catch(() => undefined);
		}, RECLAIM_INTERVAL);
	}

	stopReclaimTimer(): void {
		if (this.reclaimTimer) {
			clearInterval(this.reclaimTimer);
			this.reclaimTimer = null;
		}
	}

	getExecutorStatus(executorId: string): HeartbeatInfo | undefined {
		return this.heartbeats.get(executorId);
	}

	getAllExecutorStatuses(): HeartbeatInfo[] {
		return Array.from(this.heartbeats.values());
	}

	async retryHandoff(
		itemId: string,
	): Promise<{ success: boolean; reason?: string; reEmittedTo?: string }> {
		const workflow = loadWorkflow(this.root);
		if (!workflow) {
			return { success: false, reason: "No workflow found" };
		}

		const item = workflow.items.find((i) => i.id === itemId);
		if (!item) {
			return { success: false, reason: `Item ${itemId} not found` };
		}

		if (!item.handoff) {
			return { success: false, reason: `Item ${itemId} has no pending handoff` };
		}

		if (new Date(item.handoff.expiresAt) >= new Date()) {
			return { success: false, reason: `Handoff for ${itemId} has not expired yet` };
		}
		const retryCount = item.retryCount ?? 0;
		if (retryCount >= 3) {
			const now = new Date();
			const deadLetter: HandoffPayload = {
				itemId,
				from: item.handoff.from,
				to: "human",
				summary: `Retry limit exceeded for ${itemId}; human recovery required.`,
				evidence: item.handoff.evidence,
				timestamp: now.toISOString(),
				expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(),
			};
			const persisted = await this.gateway.retry(this.root, {
				itemId,
				deadLetter: true,
				handoff: deadLetter,
				retryCount,
			});
			if (!persisted.ok) return { success: false, reason: persisted.reason };
			return { success: true, reEmittedTo: "human" };
		}

		const previousTo = item.handoff.to;
		const previousFrom = item.handoff.from;
		const summary = item.handoff.summary;
		const evidence = item.handoff.evidence;

		const manifest =
			this.manifest ?? loadHarness(resolveHarnessRoot(this.root, DEFAULT_HARNESS_VERSION));
		if (!manifest?.executors) {
			return { success: false, reason: "No executor registry available for retry" };
		}

		const registry = manifest.executors;
		const currentExecutor = item.handoff.executorId;

		const candidates = registry.executors
			.filter((e) => e.id !== currentExecutor)
			.sort((a, b) => a.priority - b.priority);

		const nextExecutor = candidates.find((e) => {
			const hb = this.heartbeats.get(e.id);
			return !hb || hb.isOnline;
		});

		if (!nextExecutor) {
			return { success: false, reason: "No other executor available for retry" };
		}

		const ttlMinutes = 30;
		const now = new Date();
		const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);

		const nextHandoff: HandoffPayload = {
			itemId,
			from: previousFrom,
			to: previousTo,
			summary,
			evidence,
			timestamp: now.toISOString(),
			expiresAt: expiresAt.toISOString(),
			executorId: nextExecutor.id,
		};
		const persisted = await this.gateway.retry(this.root, {
			itemId,
			handoff: nextHandoff,
			retryCount: retryCount + 1,
			lastOperationKey: `retry:${itemId}:${retryCount + 1}:${nextExecutor.id}`,
		});
		if (!persisted.ok) return { success: false, reason: persisted.reason };

		if (this.onHandoffEvent) {
			this.onHandoffEvent({
				itemId,
				from: previousFrom,
				to: previousTo,
				summary,
				evidence,
				executorId: nextExecutor.id,
				timestamp: now.toISOString(),
				expiresAt: expiresAt.toISOString(),
				action: "retry",
			});
		}

		return { success: true, reEmittedTo: nextExecutor.id };
	}

	/** Unexpired handoffs, as the store records them in the items. */
	getPendingHandoffs(): { itemId: string; to: string; expiresAt: string }[] {
		const workflow = loadWorkflow(this.root);
		if (!workflow) return [];
		const now = Date.now();
		return workflow.items.flatMap((item) =>
			item.handoff && Date.parse(item.handoff.expiresAt) >= now
				? [{ itemId: item.id, to: item.handoff.to, expiresAt: item.handoff.expiresAt }]
				: [],
		);
	}
}
