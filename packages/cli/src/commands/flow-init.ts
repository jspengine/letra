import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import chalk from "chalk";
import { ADAPTER_REGISTRY } from "../adapters/registry.js";
import ora from "ora";
import { generateAdapters } from "../adapters/generate.js";
import { generateHermesAdapter } from "../adapters/hermes.js";
import { logEntry } from "../session-log.js";
import { DiagnosticEngine } from "../diagnostics/engine.js";
import { loadHealthRecord, mergeScanResults, saveHealthRecord } from "../health-record.js";
import { DEFAULT_HARNESS_VERSION, loadHarness, workspaceHarnessRoot } from "../harness/loader.js";
import type { StageDef, StagePhases } from "../harness/types.js";
import {
	resolveWorkspaceRoot,
	getWorkflowPath,
	type WorkspaceResolution,
} from "../workspace/resolver.js";
import { getLetraDir } from "./../workspace/resolver.js";
import {
	commitWorkspaceTransaction,
	recoverWorkspaceTransaction,
	withWorkspaceTransactionLock,
	withWorkspaceTransactionLockSync,
	workspaceTransactionLockOwnerPid,
} from "../domain-operations/workspace-transaction.js";
import { normalizeStageZone, type LegacyStageZone, type StageZone, type ValidationEvidence } from "@letra/types";
import { externalizeSnapshots, hasEmbeddedSnapshots } from "../security/snapshot-migration.js";
import {
	clearStagedSnapshotWrites,
	stagedSnapshotTransactionWrites,
	stagedSnapshotWrites,
	type SecurityBaselineRef,
	type SecurityReviewRef,
} from "../security/snapshot-store.js";
import { writePreMigrationBackup, writeRotatingBackup } from "../workflow-backups.js";

export interface Stage {
	id: string;
	name: string;
	order: number;
	/** Persisted as written; loadWorkflow reads `todo`/`doing` as `preparation`/`flow` (ITEM-69). */
	zone?: StageZone | LegacyStageZone;
	phases?: StagePhases;
	stageId?: string;
	allow?: string[];
	validate?: string[];
	color?: string;
	gate?: string | null;
}

export interface Task {
	id: string;
	description: string;
	done: boolean;
}

export interface ItemHandoff {
	status?: "pending" | "accepted" | "completed" | "expired" | "superseded" | "cancelled";
	from: string;
	to: string;
	summary: string;
	evidence: string[];
	timestamp: string;
	expiresAt: string;
	executorId?: string;
	targetExecutorId?: string;
	targetIdentityId?: string;
	/** When the recipient took the handoff (ITEM-56). */
	acceptedAt?: string;
	/** Taken after `expiresAt`: the reservation had lapsed, the handoff still held. */
	lateAcceptance?: boolean;
	/** Minutes between `expiresAt` and `acceptedAt` for a late acceptance. */
	lateByMinutes?: number;
}

/** ITEM-78: one rework recorded on the item by request_rework. */
export interface ItemReworkEntry {
	from: string;
	to: string;
	/** "spec" | "code" | "pr", when the workflow declares it. */
	kind?: string;
	reason: string;
	actor: string;
	at: string;
}

/** ITEM-78: reworks kept on the item; older ones fall off. */
export const MAX_STORED_REWORKS = 10;

export interface Item {
	id: string;
	description: string;
	stage: string;
	createdAt: string;
	source?: "github" | "linear";
	sourceUrl?: string;
	spec?: string;
	/** ITEM-71: position in the queue (smaller first); set by ITEM-70, only read by `next_work`. */
	rank?: number;
	/** ITEM-71: items that must be done before this one is eligible. */
	dependsOn?: string[];
	/** ITEM-71: when the item entered its current stage, for the `fifo` order; `createdAt` when absent. */
	stageEnteredAt?: string;
	workflowVersionId?: string;
	workflowVersionNumber?: number;
	tasks?: Task[];
	claimedBy?: string;
	claimedAt?: string;
	claimExecutorId?: string;
	claimCapability?: string;
	claimRevision?: string;
	claimExpiresAt?: string;
	claimTtlMinutes?: number;
	activityStatus?: "started" | "heartbeat" | "succeeded" | "failed";
	activityStartedAt?: string;
	lastHeartbeatAt?: string;
	lastFailure?: { code: string; message: string; recovery: string; at: string };
	validation?: ValidationEvidence;
	/**
	 * ITEM-88: the immutable pre-Code snapshot and the latest item-scoped
	 * Security report live in `reports/security/`; the item keeps their hashes.
	 */
	securityBaselineRef?: SecurityBaselineRef;
	securityReviewRef?: SecurityReviewRef;
	retryCount?: number;
	lastOperationKey?: string;
	currentPhase?: string;
	repetitionState?: Record<string, { count: number; firstTraversalAt: string }>;
	handoff?: ItemHandoff;
	handoffHistory?: ItemHandoff[];
	/** ITEM-78: the item's recent reworks, newest last; the direction exposes the last three. */
	reworkHistory?: ItemReworkEntry[];
}

export interface SpecLink {
	path: string;
	aliases?: string[];
}

export interface WebhookConfig {
	id: string;
	url: string;
	events: string[];
	label?: string;
	lastStatus?: "ok" | "error";
	lastSentAt?: string;
}

export interface LegacyWorkflowTarget {
	id: string;
	path: string;
	projectType?: string;
	buildCommand?: string | null;
	testCommand?: string | null;
	adapters?: string[];
}

export interface WorkflowLocation {
	id: string;
	path: string;
	label: string;
	adapters: string[];
}

export interface Workflow {
	version: string;
	name: string;
	description?: string;
	language?: string;
	specLinks?: Record<string, SpecLink>;
	createdAt: string;
	updatedAt: string;
	stages: Stage[];
	items: Item[];
	tools: string[];
	/** ITEM-105: the executor of the first AI tool chosen at init; a stage that declares none prefers this one. */
	preferredExecutor?: string;
	webhooks?: WebhookConfig[];
	state?: {
		currentStage?: string;
		locked?: boolean;
	};
	targets?: LegacyWorkflowTarget[];
	locations?: WorkflowLocation[];
	template?: string;
	harnessVersion?: string;
}

function askText(query: string, defaultValue: string): Promise<string> {
	if (!process.stdin.isTTY) return Promise.resolve(defaultValue);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) => {
		const formatted = `${chalk.cyan(query)} ${chalk.gray(`(default: ${defaultValue})`)}\n> `;
		rl.question(formatted, (answer) => {
			rl.close();
			resolve(answer.trim() || defaultValue);
		});
	});
}

export function detectExistingTools(root: string): string[] {
	return Object.values(ADAPTER_REGISTRY)
		.filter((adapter) => adapter.detectionPaths.some((path) => existsSync(join(root, path))))
		.map((adapter) => adapter.id);
}

export function detectProjectName(root: string): string {
	const pkgPath = join(root, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
			if (pkg.name) return pkg.name.replace(/^@[^/]+\//, "");
		} catch {}
	}
	return resolve(root).split(/[\\/]/).pop() || "meu-projeto";
}

export function stagesFromInput(input: string): Stage[] {
	return input
		.split(",")
		.map((s, i) => {
			const trimmed = s.trim();
			if (!trimmed) return null;
			return {
				id: trimmed
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, ""),
				name: trimmed.charAt(0).toUpperCase() + trimmed.slice(1),
				order: i,
			};
		})
		.filter((s): s is Stage => s !== null);
}

function now(): string {
	return new Date().toISOString();
}

function cloneStagePhases(phases: StagePhases | undefined): StagePhases | undefined {
	if (!phases) return undefined;
	return {
		initialState: phases.initialState,
		states: Object.fromEntries(
			Object.entries(phases.states).map(([phaseId, phaseDef]) => [
				phaseId,
				{
					...phaseDef,
					actions: phaseDef.actions
						? phaseDef.actions.map((action) => ({ ...action }))
						: undefined,
					transitions: phaseDef.transitions
						? phaseDef.transitions.map((transition) => ({ ...transition }))
						: undefined,
					harness: phaseDef.harness
						? {
								...phaseDef.harness,
								tools: phaseDef.harness.tools
									? [...phaseDef.harness.tools]
									: undefined,
								checks: phaseDef.harness.checks
									? [...phaseDef.harness.checks]
									: undefined,
							}
						: undefined,
				},
			]),
		),
	};
}

export function stageFromTemplateStage(stage: StageDef): Stage {
	return {
		id: stage.id,
		name: stage.name,
		order: stage.order,
		zone: stage.zone,
		phases: cloneStagePhases(stage.phases),
	};
}

function workflowFilePath(root: string): string {
	return join(getLetraDir(root), "workflow.json");
}

function normalizedPath(path: string): string {
	return path.replace(/\\/g, "/");
}

function locationLabel(path: string, fallback: string): string {
	const name = basename(normalizedPath(path));
	return name || fallback;
}

export function migrateTargetsToLocations(workflow: Workflow): {
	workflow: Workflow;
	migrated: boolean;
} {
	let migrated = false;
	const locations: WorkflowLocation[] = Array.isArray(workflow.locations)
		? workflow.locations.map((location, index) => ({
				id: location.id || `loc-${index + 1}`,
				path: normalizedPath(location.path),
				label: location.label || locationLabel(location.path, `Projeto ${index + 1}`),
				adapters: Array.isArray(location.adapters) ? [...new Set(location.adapters)] : [],
			}))
		: [];

	if (Array.isArray(workflow.locations)) {
		migrated = workflow.locations.some(
			(location, index) =>
				location.path !== locations[index]?.path ||
				location.label !== locations[index]?.label ||
				!Array.isArray(location.adapters),
		);
	}

	const byPath = new Map(locations.map((location) => [normalizedPath(location.path), location]));
	if (Array.isArray(workflow.targets) && workflow.targets.length > 0) {
		for (const target of workflow.targets) {
			const targetPath = normalizedPath(target.path);
			const targetAdapters = Array.isArray(target.adapters) ? target.adapters : [];
			const existing = byPath.get(targetPath);
			if (existing) {
				existing.adapters = [...new Set([...existing.adapters, ...targetAdapters])];
			} else {
				const location: WorkflowLocation = {
					id: target.id?.replace(/^target-/, "loc-") || `loc-${locations.length + 1}`,
					path: targetPath,
					label: locationLabel(targetPath, `Projeto ${locations.length + 1}`),
					adapters: [...new Set(targetAdapters)],
				};
				locations.push(location);
				byPath.set(targetPath, location);
			}
		}
		workflow.targets = undefined;
		migrated = true;
	}

	if (Array.isArray(workflow.locations) || migrated) {
		workflow.locations = locations;
	}

	return { workflow, migrated };
}

function sha256Text(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Parses workflow.json and applies the read-time normalisations (no file is written). */
function parseWorkflow(text: string): Workflow {
	const workflow = JSON.parse(text) as Workflow;
	// ITEM-69: readers compare only the four zones; old values are read as
	// new ones here, without a migration of the file.
	if (Array.isArray(workflow.stages))
		for (const stage of workflow.stages) {
			const zone = normalizeStageZone(stage.zone);
			if (zone) stage.zone = zone;
		}
	return workflow;
}

/**
 * Rewrites workflow.json after a migration: under the workspace lock, with a
 * backup first, the snapshot files written and verified before the item
 * references replace them (ITEM-88), and the workflow replaced atomically with a
 * hash check against the contents the migration started from.
 */
function migrateWorkflowFile(root: string, filePath: string): Workflow {
	return withWorkspaceTransactionLockSync(root, () => {
		// Read again under the lock: another process may have migrated meanwhile.
		const raw = readFileSync(filePath, "utf-8");
		const workflow = parseWorkflow(raw);
		const targets = migrateTargetsToLocations(workflow);
		const embedded = hasEmbeddedSnapshots(workflow);
		if (!targets.migrated && !embedded) return workflow;
		if (embedded) writePreMigrationBackup(root, raw);
		else writeRotatingBackup(root, raw);
		if (embedded) externalizeSnapshots(root, workflow);
		if (targets.migrated) workflow.updatedAt = now();
		commitWorkspaceTransaction(root, {
			transactionId: randomUUID(),
			writes: [{ path: filePath, expectedHash: sha256Text(raw), contents: JSON.stringify(workflow, null, 2) }],
			validate: () => {},
		});
		return workflow;
	});
}

export function loadWorkflow(root: string): Workflow | null {
	recoverWorkspaceTransaction(root);
	const filePath = workflowFilePath(root);
	if (!existsSync(filePath)) return null;
	let workflow: Workflow;
	try {
		workflow = parseWorkflow(readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
	try {
		const needsTargets = Array.isArray(workflow.targets) && workflow.targets.length > 0;
		const needsLocations =
			Array.isArray(workflow.locations) &&
			workflow.locations.some((location) => !Array.isArray(location.adapters) || location.path !== normalizedPath(location.path));
		if (!needsTargets && !needsLocations && !hasEmbeddedSnapshots(workflow)) return workflow;
		return migrateWorkflowFile(root, filePath);
	} catch {
		// The migration could not run now (a busy lock, a read-only disk): the
		// file is untouched and the next load tries again. Readers get the
		// workflow as parsed, with the location migration applied in memory.
		return migrateTargetsToLocations(workflow).workflow;
	}
}

/**
 * ITEM-78: primaryItemId is gone. A workflow written by an older version may still
 * carry it; it is ignored on read and dropped on the next write.
 */
function withoutLegacyFields(workflow: Workflow): Workflow {
	const { primaryItemId: _ignored, ...rest } = workflow as Workflow & { primaryItemId?: string };
	return rest;
}

export function saveWorkflow(root: string, workflow: Workflow): void {
	withWorkspaceTransactionLockSync(root, () => saveWorkflowUnlocked(root, workflow));
}
function saveWorkflowUnlocked(root: string, workflow: Workflow): void {
	const dir = getLetraDir(root);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const filePath = workflowFilePath(root);
	let existing: string | null = null;
	if (existsSync(filePath)) {
		try {
			existing = readFileSync(filePath, "utf-8");
			// ITEM-88: the copies rotate, keeping the newest 20.
			writeRotatingBackup(root, existing);
		} catch {
			// best-effort backup
		}
	}
	const body = JSON.stringify(withoutLegacyFields(workflow), null, 2);
	const staged = stagedSnapshotWrites(workflow);
	if (staged && staged.size > 0) {
		// ITEM-88: the snapshot files staged by the operation and workflow.json
		// commit together, so a reference never lands without its file.
		const writes = stagedSnapshotTransactionWrites(root, workflow);
		writes.push({ path: filePath, expectedHash: existing === null ? null : sha256Text(existing), contents: body });
		commitWorkspaceTransaction(root, { transactionId: randomUUID(), writes, validate: () => {} });
		clearStagedSnapshotWrites(workflow);
		return;
	}
	const temporaryPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
	writeFileSync(temporaryPath, body, "utf-8");
	renameSync(temporaryPath, filePath);
}

export function loadWorkspaceWorkflow(cwd?: string): {
	workflow: Workflow | null;
	resolution: WorkspaceResolution;
} {
	const resolution = resolveWorkspaceRoot(cwd);
	const workflow = loadWorkflow(resolution.targetDir);
	return { workflow, resolution };
}

export function saveWorkspaceWorkflow(workflow: Workflow, resolution: WorkspaceResolution): void {
	saveWorkflow(resolution.targetDir, workflow);
}

export type WriteWorkflowSource =
	| "flow-move"
	| "flow-backlog"
	| "flow-edit"
	| "flow-import"
	| "flow-bind"
	| "flow-init"
	| "flow-ac"
	| "flow-claim"
	| "flow-release"
	| "flow-handoff"
	| "flow-handoff-rollback"
	| "flow-validate"
	| "security-review"
	| "orchestrator"
	| "orchestrator-gateway"
	| "orchestrator-reclaim"
	| "orchestrator-retry"
	| "mcp-create-item"
	| "mcp-link-item-spec"
	| "init"
	| "stage-drift"
	| "web-ui"
	| "web-ui-gate-decision";

export interface WriteWorkflowOptions {
	workflow: Workflow;
	source: WriteWorkflowSource;
	/** Item whose direction expectedRevision is compared against; without it, the workspace direction. */
	itemId?: string;
	skipAdapters?: boolean;
	skipSitrep?: boolean;
	skipLog?: boolean;
	skipEngine?: boolean;
	quiet?: boolean;
	confineAdapterWrites?: boolean;
	resolution?: import("../workspace/resolver.js").WorkspaceResolution;
	/** Revision observed immediately before the mutation. Checked under the write lock. */
	expectedRevision?: string;
}

export interface WriteWorkflowResult {
	ok: boolean;
	filesUpdated: string[];
	error?: string;
}

let workflowWriteQueue: Promise<void> = Promise.resolve();

const ADAPTER_TARGETS: Record<string, string> = {
	cursor: ".cursor/rules/letra.mdc",
	opencode: "AGENTS.md",
	vscode: ".github/copilot-instructions.md",
	"claude-code": "CLAUDE.md",
	windsurf: ".windsurfrules",
	hermes: ".hermes/instructions.md",
};

/** Runs one workflow write at a time in this process, under the transaction lock. */
async function queuedWorkflowWrite<T>(root: string, write: () => Promise<T>): Promise<T> {
	let release!: () => void;
	const previous = workflowWriteQueue;
	workflowWriteQueue = new Promise<void>((resolve) => { release = resolve; });
	await previous;
	try {
		return await withWorkspaceTransactionLock(root, write);
	} finally {
		release();
	}
}

export async function writeWorkflow(
	root: string,
	options: WriteWorkflowOptions,
): Promise<WriteWorkflowResult> {
	return queuedWorkflowWrite(root, () => writeWorkflowUnlocked(root, options));
}

/** A configuration change refused on the workflow read under the lock. */
export interface WorkflowConfigRefusal {
	status: number;
	error: string;
}

export interface UpdateWorkflowConfigOptions
	extends Omit<WriteWorkflowOptions, "workflow" | "itemId" | "expectedRevision"> {
	/**
	 * Applies the change to the workflow read under the lock. Synchronous on
	 * purpose: nothing can be awaited between that read and the write.
	 */
	// biome-ignore lint/suspicious/noConfusingVoidType: a mutation that applies its field returns nothing; only a refusal returns a value.
	mutate: (workflow: Workflow) => void | WorkflowConfigRefusal;
	/** Keep `updatedAt` as read (webhook delivery status is not an edit). */
	keepUpdatedAt?: boolean;
	/** Base to start from when there is no workflow yet (setup from the board); otherwise 404 "No workflow". */
	whenMissing?: () => Workflow;
}

export type UpdateWorkflowConfigResult =
	| { ok: true; workflow: Workflow; filesUpdated: string[] }
	| { ok: false; status: number; error: string };

/** In-process holds of the lock (a domain operation of this same server) are waited for this many times. */
const CONFIG_IN_PROCESS_RETRIES = 40;
const CONFIG_IN_PROCESS_RETRY_MS = 50;

function isWorkflowConfigRefusal(value: unknown): value is WorkflowConfigRefusal {
	return typeof value === "object" && value !== null && typeof (value as WorkflowConfigRefusal).status === "number";
}

/**
 * ITEM-79: the single write path for workspace configuration (board routes,
 * webhook status). Re-reads the workflow under the transaction lock and
 * applies only the caller's field, so an item change written by another
 * request or process between the caller's read and this write is kept.
 */
export async function updateWorkflowConfig(
	root: string,
	options: UpdateWorkflowConfigOptions,
): Promise<UpdateWorkflowConfigResult> {
	const { mutate, keepUpdatedAt, whenMissing, ...writeOptions } = options;
	for (let attempt = 0; ; attempt++) {
		try {
			return await queuedWorkflowWrite(root, async (): Promise<UpdateWorkflowConfigResult> => {
				const workflow = loadWorkflow(root) ?? whenMissing?.() ?? null;
				if (!workflow) return { ok: false, status: 404, error: "No workflow" };
				const refusal = mutate(workflow);
				if (isWorkflowConfigRefusal(refusal)) return { ok: false, ...refusal };
				if (!keepUpdatedAt) workflow.updatedAt = now();
				const written = await writeWorkflowUnlocked(root, { ...writeOptions, workflow });
				if (!written.ok) return { ok: false, status: 500, error: written.error ?? "WORKFLOW_WRITE_FAILED" };
				return { ok: true, workflow, filesUpdated: written.filesUpdated };
			});
		} catch (error) {
			if (!(error instanceof Error) || !error.message.startsWith("WORKSPACE_TRANSACTION_BUSY")) throw error;
			// Another process kept the lock through every retry of acquire():
			// refuse. A hold by this process (a domain operation awaiting
			// inside the lock) is not retried by acquire(), so wait for it here.
			const holder = workspaceTransactionLockOwnerPid(root);
			if ((holder !== null && holder !== process.pid) || attempt >= CONFIG_IN_PROCESS_RETRIES)
				return { ok: false, status: 409, error: "WORKSPACE_TRANSACTION_BUSY" };
			await new Promise((resolveDelay) => setTimeout(resolveDelay, CONFIG_IN_PROCESS_RETRY_MS));
		}
	}
}

async function writeWorkflowUnlocked(
	root: string,
	options: WriteWorkflowOptions,
): Promise<WriteWorkflowResult> {
	const {
		workflow,
		source,
		itemId,
		skipAdapters,
		skipSitrep,
		skipLog,
		skipEngine,
		quiet,
		confineAdapterWrites,
		resolution,
	} = options;

	if (!workflow.items || !Array.isArray(workflow.items)) {
		return { ok: false, filesUpdated: [], error: "workflow.items must be an array" };
	}
	if (!workflow.stages || !Array.isArray(workflow.stages)) {
		return { ok: false, filesUpdated: [], error: "workflow.stages must be an array" };
	}
	if (options.expectedRevision) {
		// Same direction the operations compare (ITEM-39): a private copy of
		// the item/Run selection here diverged from them once a Run was active.
		const { resolveOperationDirection } = await import("../agent-direction/service.js");
		const existingTarget = itemId
			? loadWorkflow(root)?.items.some((item) => item.id === itemId) === true
			: false;
		const currentRevision = resolveOperationDirection(root, existingTarget ? { itemId } : {}).revision;
		if (currentRevision !== options.expectedRevision) {
			return { ok: false, filesUpdated: [], error: `DIRECTION_STALE: expected ${options.expectedRevision}, current ${currentRevision}` };
		}
	}

	const filesUpdated: string[] = [];
	let graveIssueCount = 0;

	// 1. Persist workflow.json
	saveWorkflow(root, workflow);
	filesUpdated.push(".letra/workflow.json");

	// 2. Run engine diagnostics (AC9)
	if (!skipEngine) {
		try {
			const engine = new DiagnosticEngine(resolution?.workspaceDir ?? root);
			const diagOutput = await engine.runAll();
			const rawResults = engine.getLastResults();
			const hrRoot = resolution?.workspaceDir ?? root;
			const healthRecord = loadHealthRecord(hrRoot);
			mergeScanResults(healthRecord, rawResults);
			saveHealthRecord(hrRoot, healthRecord);
			graveIssueCount = diagOutput.suggestions.filter((s) => s.type === "error").length;
			if (diagOutput.errors.length > 0) {
				graveIssueCount += diagOutput.errors.length;
			}
			if (!quiet) {
				const totalIssues = diagOutput.fixes.length + diagOutput.suggestions.length;
				if (totalIssues > 0) {
					console.log(
						chalk.gray(
							`  Diagnóstico: ${totalIssues} issue(s), ${diagOutput.fixes.length} auto-corrigido(s)`,
						),
					);
				}
			}
		} catch (e) {
			if (!quiet) {
				console.log(chalk.yellow(`  Diagnóstico ignorado: ${e}`));
			}
		}
	}

	// 3. Regenerate adapters (AC9.5: pass grave issue count for top warning)
	if (!skipAdapters && workflow.tools && workflow.tools.length > 0) {
		const activeStage = itemId
			? workflow.items.find((i) => i.id === itemId)?.stage
			: workflow.items[0]?.stage;
		const adapterOpts = {
			source: "flow-move" as const,
			workflow: {
				name: workflow.name,
				stages: workflow.stages,
				items: workflow.items,
			},
			activeStageId: activeStage || workflow.stages[0]?.id || "backlog",
			primaryItemId: itemId || workflow.items[0]?.id,
			graveIssueCount: graveIssueCount > 0 ? graveIssueCount : undefined,
			workspaceDir: resolution?.workspaceDir,
			quiet,
			confineWrites: confineAdapterWrites,
		};
		generateAdapters(root, workflow.tools, adapterOpts);

		// Hermes-specific writing when selected
		if (workflow.tools.includes("hermes")) {
			const hermesContent = generateHermesAdapter(root);
			if (hermesContent) {
				const hermesPath = join(root, ".hermes", "instructions.md");
				const hermesDir = join(hermesPath, "..");
				if (!existsSync(hermesDir)) mkdirSync(hermesDir, { recursive: true });
				writeFileSync(hermesPath, hermesContent, "utf-8");
				filesUpdated.push(".hermes/instructions.md");
			}
		}

		for (const tool of workflow.tools) {
			const target = ADAPTER_TARGETS[tool];
			if (target) filesUpdated.push(target);
		}
	}

	// 4. Estado vivo pertence a direction; context.md é memória humana curada.

	// 5. Log
	if (!skipLog) {
		try {
			logEntry(
				resolution?.workspaceDir ?? root,
				"system",
				`workflow_updated via ${source}` as const,
			);
		} catch {}
	}

	return { ok: true, filesUpdated };
}

export async function flowInit(
	root: string,
	options?: { quick?: boolean; template?: string },
): Promise<Workflow> {
	if (!process.stdin.isTTY && !options?.quick) {
		console.log(chalk.yellow("Non-TTY: usando defaults. Passe --quick para confirmar."));
		return flowInitQuick(root);
	}

	if (options?.quick) {
		return flowInitQuick(root, options.template);
	}

	const name = await askText("Workflow name?", detectProjectName(root));
	const stagesInput = await askText(
		"Stages (comma-separated)?",
		"backlog, design, code, review, done",
	);
	const stages = stagesFromInput(stagesInput);

	const detected = detectExistingTools(root);
	const defaultTools = detected.length > 0 ? detected.join(", ") : "hermes, opencode";
	const toolsInput = await askText("Tools (comma-separated)?", defaultTools);
	const tools = toolsInput
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);

	const templateDefault = "none";
	const templateInput = await askText(
		"Spec template? (web-api/cli-tool/mobile-feature/campanha-marketing/pesquisa/evento/none)",
		templateDefault,
	);
	const template =
		templateInput.trim().toLowerCase() === "none"
			? undefined
			: templateInput.trim().toLowerCase();

	const locationsInput = await askText("Location paths (comma-separated, or leave empty)?", "");
	const locations: WorkflowLocation[] = [];
	if (locationsInput.trim()) {
		for (const raw of locationsInput.split(",")) {
			const t = raw.trim();
			if (!t) continue;
			locations.push({
				id:
					t
						.replace(/[^a-z0-9-_]+/gi, "-")
						.replace(/^-+|-+$/g, "")
						.toLowerCase() || `loc-${locations.length + 1}`,
				path: normalizedPath(t),
				label: locationLabel(t, `Projeto ${locations.length + 1}`),
				adapters: [],
			});
		}
	}

	const workflow: Workflow = {
		version: "1.0",
		name,
		createdAt: now(),
		updatedAt: now(),
		stages,
		items: [],
		tools,
	};

	if (template) workflow.template = template;
	if (template) workflow.harnessVersion = DEFAULT_HARNESS_VERSION;
	if (locations.length > 0) workflow.locations = locations;

	return workflow;
}

async function flowInitQuick(root: string, templateId = "flow-main"): Promise<Workflow> {
	const defaultName = detectProjectName(root);
	// `--quick` keeps its inline stages unless the workspace carries a harness of its own.
	const own = workspaceHarnessRoot(root);
	const harness = own ? loadHarness(own) : null;
	const template = harness?.flows?.[templateId];
	const templateStages = template?.stages;
	const stages =
		templateStages && templateStages.length > 0
			? templateStages.map(stageFromTemplateStage)
			: [
					{ id: "backlog", name: "Backlog", order: 0, zone: "todo" as const },
					{ id: "design", name: "Design", order: 1, zone: "doing" as const },
					{ id: "code", name: "Code", order: 2, zone: "doing" as const },
					{ id: "review", name: "Review", order: 3, zone: "doing" as const },
					{ id: "done", name: "Done", order: 4, zone: "done" as const },
				];
	const tools = detectExistingTools(root);
	if (tools.length === 0) {
		tools.push("hermes", "opencode");
	}

	const workflow: Workflow = {
		version: "1.0",
		name: defaultName,
		createdAt: now(),
		updatedAt: now(),
		stages,
		items: [],
		tools,
		template: template?.id ?? templateId,
		harnessVersion: DEFAULT_HARNESS_VERSION,
	};

	return workflow;
}

export async function flowInitAction(
	targetPath: string | undefined,
	options?: { quick?: boolean; template?: string },
): Promise<void> {
	const root = resolve(process.cwd(), targetPath || ".");
	const filePath = workflowFilePath(root);

	if (existsSync(filePath)) {
		console.log(chalk.yellow("Workflow already exists at .letra/workflow.json"));
		return;
	}

	const spinner = ora("Setting up workflow...").start();

	try {
		spinner.stop();
		const workflow = await flowInit(root, options);
		spinner.start();

		writeWorkflow(root, { workflow, source: "flow-init", skipSitrep: true });

		spinner.succeed(chalk.green("Workflow created at .letra/workflow.json"));
		console.log("");
		console.log(`  Name:   ${chalk.cyan(workflow.name)}`);
		console.log(`  Stages: ${chalk.cyan(workflow.stages.map((s) => s.name).join(" → "))}`);
		console.log(`  Tools:  ${chalk.cyan(workflow.tools.join(", "))}`);
		console.log("");
		console.log("  Next steps:");
		console.log(
			`    ${chalk.cyan("letra flow backlog add <desc>")}   Add items to your backlog`,
		);
		console.log(`    ${chalk.cyan("letra flow board")}                View your board`);
	} catch (error) {
		spinner.fail(chalk.red("Failed to create workflow"));
		process.exit(1);
	}
}

