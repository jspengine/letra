/**
 * `letra usage report` (ITEM-93): real token usage per item and, approximately,
 * per Letra operation, read from the local session log.
 */
import { queryLog } from "../session-log.js";
import { UNATTRIBUTED, type UsageOperation } from "./record.js";

export interface BenchEstimates {
	source: string;
	/** `mcp.tools_list.agent` of the benchmark: paid once per session. */
	toolsListAgentTokens: number;
	/** Benchmark estimate of what one call of an operation hands the agent, by tool name. */
	operationTokens: Record<string, number>;
}

export interface ItemUsage {
	itemId: string;
	sessions: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	totalTokens: number;
	models: string[];
	sources: { hook: number; execution_event: number };
	operations: UsageOperation[];
}

export interface Calibration {
	itemId: string;
	source: string;
	realTotalTokens: number;
	estimatedTokens: number;
	/** (real - estimated) / estimated, in percent with one decimal; null when the estimate is 0. */
	differencePercent: number | null;
	operations: {
		realApproxTokens: number;
		estimatedTokens: number;
		differencePercent: number | null;
		unestimatedTools: string[];
	};
}

export interface UsageReport {
	items: ItemUsage[];
	total: {
		totalTokens: number;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheCreationTokens: number;
	};
	calibration?: Calibration;
}

const n = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const percent = (real: number, estimate: number): number | null =>
	estimate > 0 ? Math.round(((real - estimate) / estimate) * 1000) / 10 : null;

interface Accumulator extends ItemUsage {
	sessionIds: Set<string>;
	modelSet: Set<string>;
	opMap: Map<string, UsageOperation>;
}

export function buildUsageReport(
	root: string,
	options: { itemId?: string; estimates?: BenchEstimates } = {},
): UsageReport {
	const entries = queryLog(root, { all: true, debug: true }).filter(
		(entry) =>
			entry.action === "agent_usage" ||
			(entry.action === "agent_execution_event" && typeof entry.details?.usage === "object"),
	);
	const byItem = new Map<string, Accumulator>();
	const slot = (itemId: string): Accumulator => {
		let item = byItem.get(itemId);
		if (!item) {
			item = {
				itemId,
				sessions: 0,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				totalTokens: 0,
				models: [],
				sources: { hook: 0, execution_event: 0 },
				operations: [],
				sessionIds: new Set(),
				modelSet: new Set(),
				opMap: new Map(),
			};
			byItem.set(itemId, item);
		}
		return item;
	};
	const add = (
		item: Accumulator,
		source: keyof ItemUsage["sources"],
		counts: Record<string, unknown>,
	) => {
		item.inputTokens += n(counts.inputTokens);
		item.outputTokens += n(counts.outputTokens);
		item.cacheReadTokens += n(counts.cacheReadTokens);
		item.cacheCreationTokens += n(counts.cacheCreationTokens);
		item.sources[source] += 1;
		if (typeof counts.model === "string") item.modelSet.add(counts.model);
	};

	for (const entry of entries) {
		if (entry.action === "agent_usage") {
			const itemId =
				typeof entry.details.itemId === "string"
					? entry.details.itemId
					: (entry.itemId ?? UNATTRIBUTED);
			if (options.itemId && itemId !== options.itemId) continue;
			const item = slot(itemId);
			add(item, "hook", entry.details);
			if (typeof entry.details.sessionId === "string")
				item.sessionIds.add(entry.details.sessionId);
			const operations = Array.isArray(entry.details.operations)
				? (entry.details.operations as UsageOperation[])
				: [];
			for (const op of operations) {
				const current = item.opMap.get(op.tool) ?? {
					tool: op.tool,
					calls: 0,
					approxTokens: 0,
				};
				current.calls += n(op.calls);
				current.approxTokens += n(op.approxTokens);
				item.opMap.set(op.tool, current);
			}
		} else {
			const itemId = entry.itemId ?? UNATTRIBUTED;
			if (options.itemId && itemId !== options.itemId) continue;
			add(slot(itemId), "execution_event", entry.details.usage as Record<string, unknown>);
		}
	}

	const items: ItemUsage[] = [...byItem.values()]
		.map(({ sessionIds, modelSet, opMap, ...item }) => ({
			...item,
			sessions: sessionIds.size,
			models: [...modelSet].sort(),
			operations: [...opMap.values()].sort(
				(a, b) => b.approxTokens - a.approxTokens || a.tool.localeCompare(b.tool),
			),
			totalTokens:
				item.inputTokens +
				item.outputTokens +
				item.cacheReadTokens +
				item.cacheCreationTokens,
		}))
		.sort((a, b) =>
			a.itemId === UNATTRIBUTED
				? 1
				: b.itemId === UNATTRIBUTED
					? -1
					: a.itemId.localeCompare(b.itemId, undefined, { numeric: true }),
		);

	const sum = (
		key:
			| "totalTokens"
			| "inputTokens"
			| "outputTokens"
			| "cacheReadTokens"
			| "cacheCreationTokens",
	) => items.reduce((total, item) => total + item[key], 0);
	const report: UsageReport = {
		items,
		total: {
			totalTokens: sum("totalTokens"),
			inputTokens: sum("inputTokens"),
			outputTokens: sum("outputTokens"),
			cacheReadTokens: sum("cacheReadTokens"),
			cacheCreationTokens: sum("cacheCreationTokens"),
		},
	};

	if (options.itemId && options.estimates && items.length === 1) {
		const [item] = items;
		const { estimates } = options;
		const unestimatedTools: string[] = [];
		let estimatedOps = 0;
		let realOps = 0;
		for (const op of item.operations) {
			const per = estimates.operationTokens[op.tool];
			if (per === undefined) {
				unestimatedTools.push(op.tool);
				continue;
			}
			estimatedOps += per * op.calls;
			realOps += op.approxTokens;
		}
		const estimated = estimates.toolsListAgentTokens * item.sessions + estimatedOps;
		report.calibration = {
			itemId: item.itemId,
			source: estimates.source,
			realTotalTokens: item.totalTokens,
			estimatedTokens: estimated,
			differencePercent: percent(item.totalTokens, estimated),
			operations: {
				realApproxTokens: realOps,
				estimatedTokens: estimatedOps,
				differencePercent: percent(realOps, estimatedOps),
				unestimatedTools,
			},
		};
	}
	return report;
}

const fmt = (value: number) => value.toLocaleString("en-US");

export function formatUsageReport(report: UsageReport): string {
	const lines = [
		"Letra usage report (real tokens, measured by the agent adapter)",
		"Per-item totals are real counts from the transcript. Per-operation costs are APPROXIMATE: the output of the message that holds the Letra tool call plus the context growth of the next message.",
		"Total = input + output + cache read + cache creation. Cache reads repeat the context on every turn, so the total is not a bill.",
		"",
	];
	if (report.items.length === 0) {
		lines.push(
			"No usage recorded yet. Install the hook with `letra sync --usage-hook` or report it through execution_event.",
		);
		return lines.join("\n");
	}
	for (const item of report.items) {
		lines.push(
			`${item.itemId}: ${fmt(item.totalTokens)} tokens in ${item.sessions} session(s)` +
				(item.sources.execution_event
					? `, ${item.sources.execution_event} execution_event report(s)`
					: ""),
			`  input ${fmt(item.inputTokens)} | output ${fmt(item.outputTokens)} | cache read ${fmt(item.cacheReadTokens)} | cache creation ${fmt(item.cacheCreationTokens)}` +
				(item.models.length ? ` | model ${item.models.join(", ")}` : ""),
		);
		if (item.operations.length) {
			lines.push("  operations (approximate):");
			for (const op of item.operations)
				lines.push(
					`    ${op.tool.padEnd(22)} ${String(op.calls).padStart(4)} call(s)  ~${fmt(op.approxTokens)} tokens`,
				);
		}
		lines.push("");
	}
	lines.push(`Total: ${fmt(report.total.totalTokens)} tokens`);
	if (report.calibration) {
		const c = report.calibration;
		const sign = (value: number | null) =>
			value === null ? "n/a" : `${value > 0 ? "+" : ""}${value}%`;
		lines.push(
			"",
			`Calibration for ${c.itemId} (estimate: ${c.source})`,
			`  real total ${fmt(c.realTotalTokens)} vs benchmark estimate ${fmt(c.estimatedTokens)} (tools list per session + operations): ${sign(c.differencePercent)}`,
			`  operations only: real ~${fmt(c.operations.realApproxTokens)} vs estimate ${fmt(c.operations.estimatedTokens)}: ${sign(c.operations.differencePercent)}`,
		);
		if (c.operations.unestimatedTools.length)
			lines.push(`  no benchmark estimate for: ${c.operations.unestimatedTools.join(", ")}`);
	}
	return lines.join("\n");
}
