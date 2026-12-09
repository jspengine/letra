import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveFallbackDirection } from "../agent-direction/fallback.js";
import { surfacePayload } from "../domain-operations/compact-result.js";
import { loadWorkflow } from "../commands/flow-init.js";
import { directionJson, directionSinceJson, withDirectionScope } from "../commands/direction.js";
import {
	claimOperation,
	completeAcOperation,
	type OperationResult,
} from "../domain-operations/service.js";
import { readExecutionRuns } from "../execution-runs/store.js";
import { createLetraMcpServer } from "../mcp/server.js";
import { getLetraDir, resolveWorkspaceRoot } from "../workspace/resolver.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";
import { createBenchFixture, FIXTURE_ITEM_ID, FIXTURE_REFUSAL_ITEM_ID } from "./fixture.js";

/**
 * Context-cost benchmark (ITEM-49a).
 *
 * Measures what Letra hands to an agent, in bytes and estimated tokens, so
 * that each reduction item can prove its saving by comparing two reports.
 * It only measures: no threshold here fails because a number moved.
 */

export const REPORT_SCHEMA_VERSION = 1;
export const TOKEN_ESTIMATE = "ceil(characters / 4)";
const ROOT_PLACEHOLDER = "<ROOT>";
/** Top-level directories not copied when measuring a real workspace. */
const EXCLUDED_WORKSPACE_DIRS = new Set([
	"backups",
	"session-log",
	"snapshots",
	"cache",
	"reports",
	"operations",
	"identity",
]);

export interface Measure {
	bytes: number;
	tokens: number;
}

export interface ContextCostReport {
	schemaVersion: number;
	mode: "fixture" | "workspace";
	harnessVersion: string;
	gitRevision: string;
	tokenEstimate: string;
	measures: Record<string, Measure>;
	detail: {
		mcpTools: { agent: number; full: number };
		workflowItems: number;
		heaviestItemFields: Array<{ field: string; bytes: number }>;
		operationReasonCodes: Record<string, string>;
		skipped: string[];
	};
}

export function measureText(text: string): Measure {
	return { bytes: Buffer.byteLength(text, "utf8"), tokens: Math.ceil(text.length / 4) };
}

/** Replaces every spelling of the workspace path so sizes do not depend on where it lives. */
export function normalizeRoot(text: string, root: string): string {
	const spellings = new Set([root, root.replaceAll("\\", "/"), root.replaceAll("\\", "\\\\")]);
	let out = text;
	for (const spelling of [...spellings].sort((a, b) => b.length - a.length))
		out = out.replaceAll(spelling, ROOT_PLACEHOLDER);
	return out;
}

function gitRevision(): string {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
			.toString()
			.trim();
	} catch {
		return "unknown";
	}
}

function mcpText(result: Awaited<ReturnType<Client["callTool"]>>): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
	return content.find((entry) => entry.type === "text")?.text ?? "";
}

async function withMcpClient<T>(
	root: string,
	options: Parameters<typeof createLetraMcpServer>[1],
	use: (client: Client) => Promise<T>,
): Promise<T> {
	const server = createLetraMcpServer(root, options);
	const client = new Client({ name: "context-cost-bench", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	try {
		return await use(client);
	} finally {
		await client.close();
		await server.close();
	}
}

async function measureTools(
	root: string,
	profile: "agent" | "full",
): Promise<{ measure: Measure; count: number }> {
	return withMcpClient(
		root,
		// The full profile hides workflow-admin tools unless a human is bound;
		// listing never calls them, so a placeholder binding exposes all of them.
		profile === "full" ? { profile, resolveBoundHumanActor: () => "human:bench" } : { profile },
		async (client) => {
			const { tools } = await client.listTools();
			return { measure: measureText(JSON.stringify(tools)), count: tools.length };
		},
	);
}

interface DirectionTargets {
	itemId?: string;
	runId?: string;
}

/** What `letra direction --json` (lean, the default) or `--json --full` prints (ITEM-46). */
function cliDirection(root: string, targets: { itemId?: string; runId?: string }, full = false): string {
	const direction = withDirectionScope(resolveFallbackDirection(root, targets), targets.itemId);
	return directionJson(root, direction, full);
}

/**
 * The revision an operation compares, read the way an agent reads it: through
 * the public direction query (`letra direction --item <id>`). A client never
 * derives a revision on its own (ITEM-39 AC6).
 */
function queryRevision(root: string, itemId: string): string {
	return resolveFallbackDirection(root, { itemId }).revision;
}

type DirectionCase = "workspace" | "item" | "run";

async function measureDirections(
	root: string,
	targets: DirectionTargets,
	which: DirectionCase[],
	measures: Record<string, Measure>,
	skipped: string[],
): Promise<void> {
	const all: Record<DirectionCase, { itemId?: string; runId?: string } | null> = {
		workspace: {},
		item: targets.itemId ? { itemId: targets.itemId } : null,
		run: targets.runId ? { runId: targets.runId } : null,
	};
	await withMcpClient(root, { profile: "agent" }, async (client) => {
		for (const name of which) {
			const args = all[name];
			if (!args) {
				skipped.push(`direction.cli.${name}`, `direction.mcp.${name}`, `direction.cli_full.${name}`);
				continue;
			}
			measures[`direction.cli.${name}`] = measureText(
				normalizeRoot(cliDirection(root, args), root),
			);
			// `letra direction --json --full`: the whole direction, kept to see what the default saves.
			measures[`direction.cli_full.${name}`] = measureText(
				normalizeRoot(cliDirection(root, args, true), root),
			);
			const result = await client.callTool({ name: "get_direction", arguments: args });
			measures[`direction.mcp.${name}`] = measureText(normalizeRoot(mcpText(result), root));
				// ITEM-47: the answer to a since that is the current revision (the 'is it still valid?' check).
				if (name === "item" && args.itemId) {
					const current = queryRevision(root, args.itemId);
					measures["direction.cli.since_unchanged"] = measureText(
						directionSinceJson(root, withDirectionScope(resolveFallbackDirection(root, args), args.itemId), current),
					);
					// MCP binds the workspace directory, so its revision is read from its own answer.
					const mcpRevision = (JSON.parse(mcpText(result)) as { revision?: string }).revision ?? current;
					const sinceResult = await client.callTool({ name: "get_direction", arguments: { ...args, since: mcpRevision } });
					measures["direction.mcp.since_unchanged"] = measureText(mcpText(sinceResult));
				}
		}
	});
}

function measureWorkflow(
	root: string,
	measures: Record<string, Measure>,
): ContextCostReport["detail"]["heaviestItemFields"] & { items?: number } {
	const dataDir = getLetraDir(root);
	// Load first: a workspace written before ITEM-88 migrates its snapshots out
	// of workflow.json on load, and the size measured is the file the next
	// reader (the board, an operation) sees.
	const workflow = loadWorkflow(root);
	measures["workflow.total"] = measureText(readFileSync(join(dataDir, "workflow.json"), "utf8"));
	measures["board.api_workflow"] = measureText(
		JSON.stringify(workflow ?? { error: "No workflow found" }),
	);
	const items = (workflow?.items ?? []) as unknown as Array<Record<string, unknown>>;
	const perItem = items.map((item) => Buffer.byteLength(JSON.stringify(item), "utf8"));
	const total = perItem.reduce((sum, size) => sum + size, 0);
	const average = perItem.length ? Math.round(total / perItem.length) : 0;
	const maximum = perItem.length ? Math.max(...perItem) : 0;
	measures["workflow.item_average"] = { bytes: average, tokens: Math.ceil(average / 4) };
	measures["workflow.item_max"] = { bytes: maximum, tokens: Math.ceil(maximum / 4) };
	const byField = new Map<string, number>();
	for (const item of items) {
		for (const [field, value] of Object.entries(item)) {
			byField.set(
				field,
				(byField.get(field) ?? 0) + Buffer.byteLength(JSON.stringify(value) ?? "", "utf8"),
			);
		}
	}
	const heaviest = [...byField.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 3)
		.map(([field, bytes]) => ({ field, bytes }));
	return Object.assign(heaviest, { items: items.length });
}

function operationMeasures(
	name: string,
	result: OperationResult,
	root: string,
	measures: Record<string, Measure>,
): void {
	// ITEM-92: `operation.<name>` is what the surfaces (CLI printJson, MCP jsonText)
	// print: the compact response. `.domain` is the whole domain result and
	// `.next_direction` the direction part the surfaces no longer repeat.
	const body = JSON.stringify(surfacePayload(result), null, 2);
	measures[`operation.${name}`] = measureText(normalizeRoot(body, root));
	measures[`operation.${name}.domain`] = measureText(
		normalizeRoot(JSON.stringify(result, null, 2), root),
	);
	measures[`operation.${name}.next_direction`] = measureText(
		normalizeRoot(JSON.stringify(result.nextDirection, null, 2), root),
	);
}

/** Runs a claim, an accepted AC completion and a refusal on the fixture. */
async function measureOperations(
	measures: Record<string, Measure>,
): Promise<Record<string, string>> {
	const root = createBenchFixture();
	const reasonCodes: Record<string, string> = {};
	try {
		const claim = await claimOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			actor: "implementer",
			executorId: "bench",
			capability: "write_code",
			ttlMinutes: 60,
			expectedRevision: queryRevision(root, FIXTURE_ITEM_ID),
			reason: "Context cost benchmark claim.",
		});
		reasonCodes.claim = claim.reasonCode;
		if (claim.outcome !== "accepted")
			throw new Error(`bench claim refused: ${claim.reasonCode} - ${claim.reason}`);
		operationMeasures("claim", claim, root, measures);

		const runId = readExecutionRuns(root).runs.find(
			(run) => run.itemId === FIXTURE_ITEM_ID,
		)?.id;
		const completed = completeAcOperation(root, {
			itemId: FIXTURE_ITEM_ID,
			acId: "AC1",
			executorId: "bench",
			runId,
			actor: "implementer",
			evidence: ["bench evidence"],
			reason: "Context cost benchmark AC completion.",
			expectedRevision: queryRevision(root, FIXTURE_ITEM_ID),
		});
		reasonCodes.complete_ac = completed.reasonCode;
		if (completed.outcome !== "accepted")
			throw new Error(
				`bench complete_ac refused: ${completed.reasonCode} - ${completed.reason}`,
			);
		operationMeasures("complete_ac", completed, root, measures);

		const refusal = completeAcOperation(root, {
			itemId: FIXTURE_REFUSAL_ITEM_ID,
			acId: "AC1",
			actor: "implementer",
			evidence: ["bench evidence"],
			reason: "Context cost benchmark refusal.",
			expectedRevision: queryRevision(root, FIXTURE_REFUSAL_ITEM_ID),
		});
		reasonCodes.refusal = refusal.reasonCode;
		if (refusal.outcome !== "rejected")
			throw new Error(`bench refusal was not refused: ${refusal.reasonCode}`);
		operationMeasures("refusal", refusal, root, measures);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	return reasonCodes;
}

function copyWorkspaceForMeasurement(source: string): string {
	// The copy is a workspace of the (isolated) home, registered for a temporary folder.
	const copy = mkdtempSync(join(tmpdir(), "letra-bench-ws-"));
	cpSync(source, useWorkspaceFixture(copy).dir, {
		recursive: true,
		filter: (path) => {
			const first = relative(source, path).split(sep)[0];
			return !first || (first !== "workspace.json" && !EXCLUDED_WORKSPACE_DIRS.has(first));
		},
	});
	repointRunsToCopy(copy);
	return copy;
}

/**
 * A Run records the workspace it belongs to, and a direction refuses a Run from
 * another workspace (RUN_WORKSPACE_MISMATCH). In the copy, and only there, the
 * Runs are reassigned to the copy so they can be measured.
 */
function repointRunsToCopy(copy: string): void {
	const runsPath = join(getLetraDir(copy), "runtime", "runs.json");
	if (!existsSync(runsPath)) return;
	const store = JSON.parse(readFileSync(runsPath, "utf8")) as {
		runs?: Array<{ workspaceId?: string }>;
	};
	const workspaceId = resolveWorkspaceRoot(copy).workspaceRoot;
	for (const run of store.runs ?? []) run.workspaceId = workspaceId;
	writeFileSync(runsPath, JSON.stringify(store, null, 2));
}

function pickRunTargets(root: string, requestedItem?: string): DirectionTargets {
	const runs = readExecutionRuns(root).runs;
	const chosen = requestedItem
		? runs.find((run) => run.itemId === requestedItem)
		: runs.find((run) => run.status === "running");
	return chosen ? { itemId: chosen.itemId, runId: chosen.id } : { itemId: requestedItem };
}

export interface RunBenchOptions {
	mode: "fixture" | "workspace";
	/** Required when mode is "workspace": the data directory to measure (a copy is measured, never the original). */
	workspacePath?: string;
	itemId?: string;
}

export async function runContextCostBench(options: RunBenchOptions): Promise<ContextCostReport> {
	const measures: Record<string, Measure> = {};
	const skipped: string[] = [];
	const cleanup: string[] = [];
	try {
		let root: string;
		if (options.mode === "workspace") {
			if (!options.workspacePath) throw new Error("--workspace requires a path.");
			if (!statSync(options.workspacePath).isDirectory())
				throw new Error(`Not a directory: ${options.workspacePath}`);
			root = copyWorkspaceForMeasurement(options.workspacePath);
		} else {
			root = createBenchFixture();
		}
		cleanup.push(root);

		if (options.mode === "workspace") {
			await measureDirections(
				root,
				pickRunTargets(root, options.itemId),
				["workspace", "item", "run"],
				measures,
				skipped,
			);
		} else {
			// A Run exists only after a claim: measure what needs none, claim, then the Run direction.
			await measureDirections(
				root,
				{ itemId: FIXTURE_ITEM_ID },
				["workspace", "item"],
				measures,
				skipped,
			);
			const claim = await claimOperation(root, {
				itemId: FIXTURE_ITEM_ID,
				actor: "implementer",
				executorId: "bench",
				capability: "write_code",
				ttlMinutes: 60,
				expectedRevision: queryRevision(root, FIXTURE_ITEM_ID),
				reason: "Context cost benchmark run target.",
			});
			if (claim.outcome !== "accepted")
				throw new Error(`bench claim refused: ${claim.reasonCode} - ${claim.reason}`);
			await measureDirections(
				root,
				pickRunTargets(root, FIXTURE_ITEM_ID),
				["run"],
				measures,
				skipped,
			);
		}

		const heaviest = measureWorkflow(root, measures);
		const [agentTools, fullTools] = [
			await measureTools(root, "agent"),
			await measureTools(root, "full"),
		];
		measures["mcp.tools_list.agent"] = agentTools.measure;
		measures["mcp.tools_list.full"] = fullTools.measure;
		const operationReasonCodes = await measureOperations(measures);

		const workflow = loadWorkflow(root);
		return {
			schemaVersion: REPORT_SCHEMA_VERSION,
			mode: options.mode,
			harnessVersion: workflow?.harnessVersion ?? "unknown",
			gitRevision: gitRevision(),
			tokenEstimate: TOKEN_ESTIMATE,
			measures: Object.fromEntries(
				Object.entries(measures).sort(([a], [b]) => a.localeCompare(b)),
			),
			detail: {
				mcpTools: { agent: agentTools.count, full: fullTools.count },
				workflowItems: heaviest.items ?? 0,
				heaviestItemFields: [...heaviest],
				operationReasonCodes,
				skipped: [...new Set(skipped)].sort(),
			},
		};
	} finally {
		for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
	}
}

export function compareReports(before: ContextCostReport, after: ContextCostReport): string {
	if (before.schemaVersion !== after.schemaVersion) {
		throw new Error(
			`SCHEMA_VERSION_MISMATCH: before has schemaVersion ${before.schemaVersion} and after has ${after.schemaVersion}; regenerate both with the same version.`,
		);
	}
	const names = [
		...new Set([...Object.keys(before.measures), ...Object.keys(after.measures)]),
	].sort();
	const width = Math.max(...names.map((name) => name.length), "measure".length);
	const lines = [
		`${"measure".padEnd(width)}  ${"before".padStart(10)}  ${"after".padStart(10)}  change`,
	];
	for (const name of names) {
		const was = before.measures[name]?.bytes;
		const now = after.measures[name]?.bytes;
		let change = "n/a";
		if (was !== undefined && now !== undefined)
			change =
				was === 0
					? now === 0
						? "0.0%"
						: "n/a"
					: `${(((now - was) / was) * 100).toFixed(1)}%`;
		lines.push(
			`${name.padEnd(width)}  ${String(was ?? "-").padStart(10)}  ${String(now ?? "-").padStart(10)}  ${change}`,
		);
	}
	return lines.join("\n");
}
