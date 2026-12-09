import { resolve } from "node:path";
import { Command } from "commander";
import { buildUsageReport, formatUsageReport } from "../usage/report.js";
import { withWorkspaceOf } from "../workspace/entry.js";

/** `letra usage report [--item ITEM-N] [--json]` (ITEM-93 AC6/AC8). */
export default function usageCommand(): Command {
	const command = new Command("usage").description(
		"Real token usage measured by the agent adapter",
	);
	command
		.command("report")
		.description(
			"Tokens per item and, approximately, per Letra operation; with --item also compares with the benchmark estimate",
		)
		.option(
			"--item <id>",
			"Only this item (adds the calibration against the benchmark estimate)",
		)
		.option("--json", "Output JSON")
		.action(async (options: { item?: string; json?: boolean }) => {
			const root = resolve(process.cwd());
			const estimates = options.item
				? await (await import("../usage/estimates.js")).loadBenchEstimates()
				: undefined;
			const report = buildUsageReport(root, { itemId: options.item, estimates });
			if (options.json) {
				process.stdout.write(
					`${JSON.stringify(withWorkspaceOf({ approximation: "Per-operation tokens are approximate: output of the message holding the Letra tool call plus the context growth of the next message.", ...report }, root), null, 2)}\n`,
				);
				return;
			}
			console.log(formatUsageReport(report));
		});
	return command;
}
