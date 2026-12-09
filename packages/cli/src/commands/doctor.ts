import { resolve } from "node:path";
import { Command } from "commander";
import { inspectWorkspaceIntegrity } from "../workspace/integrity.js";
import { type GovernanceNotFilled, detectGovernanceNotFilled } from "../workspace/governance-skeleton.js";
import { detectStageDivergence, type StageDivergence } from "../workspace/stage-divergence.js";
import { withWorkspaceOf } from "../workspace/entry.js";

export type DoctorReport = ReturnType<typeof inspectWorkspaceIntegrity> & {
	/** ITEM-73: things worth knowing that do not make the workspace invalid (they never change the exit code). */
	warnings: Array<StageDivergence | GovernanceNotFilled>;
};

export function doctor(root = process.cwd()): DoctorReport {
	const resolved = resolve(root);
	const divergence = detectStageDivergence(resolved);
	const integrity = inspectWorkspaceIntegrity(resolved);
	// ITEM-101: governance files still empty are worth a warning, never an error.
	const notFilled = detectGovernanceNotFilled(integrity.resolution.workspaceDir);
	return { ...integrity, warnings: [...(divergence ? [divergence] : []), ...(notFilled ? [notFilled] : [])] };
}

export default function doctorCommand(): Command {
	return new Command("doctor")
		.description("Verifica a integridade semântica do workspace canônico")
		.option("--check", "Executa a verificação (opcional por compatibilidade)")
		.option("--json", "Imprime o relatório estruturado")
		.action((options: { json?: boolean }) => {
			const report = doctor();
			if (options.json) {
				process.stdout.write(`${JSON.stringify(withWorkspaceOf(report), null, 2)}\n`);
				if (!report.ok) process.exitCode = 2;
				return;
			}
			console.log(`${report.ok ? "✓" : "✗"} ${report.code}`);
			console.log(`  workspaceDir: ${report.resolution.workspaceDir}`);
			console.log(`  workspaceRoot: ${report.resolution.workspaceRoot}`);
			console.log(`  mode: ${report.resolution.mode}`);
			for (const drift of report.drifts) {
				console.log(`  ${drift.code}: ${drift.paths.join(" ↔ ")}`);
				console.log(`    recovery: ${drift.recovery}`);
			}
			for (const warning of report.warnings) {
				console.log(`  ⚠ ${warning.code}: ${warning.message}`);
				console.log(`    recovery: ${warning.recovery}`);
			}
			if (!report.ok) process.exitCode = 2;
		});
}
