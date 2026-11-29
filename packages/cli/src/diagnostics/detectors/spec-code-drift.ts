import { normalizeStageZone } from "@letra/types";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Detector, DiagnosticResult } from "../types.js";
import { searchInSource, walkDir } from "../shared/file-search.js";
import { getLetraDir } from "./../../workspace/resolver.js";

const DONE_AC_PATTERN = /-\s\[x\]\s\*\*`([^`]+)`\*\*/g;

function loadActiveStages(workflowPath: string): Set<string> {
	try {
		const raw = readFileSync(workflowPath, "utf-8");
		const wf = JSON.parse(raw);
		const stages = wf.stages || [];
		const hasZoneInfo = stages.some((s: { zone?: string }) => s.zone);
		const active = new Set<string>();
		if (hasZoneInfo) {
			for (const s of stages) {
				if (normalizeStageZone(s.zone) === "flow" || normalizeStageZone(s.zone) === "done") {
					active.add(s.id);
				}
			}
		} else {
			for (let i = 2; i < stages.length; i++) {
				const s = stages[i];
				if (s?.id) active.add(s.id);
			}
		}
		if (active.size === 0 && stages.length > 0) {
			for (let i = 1; i < stages.length; i++) {
				const s = stages[i];
				if (s?.id) active.add(s.id);
			}
		}
		return active;
	} catch {
		return new Set(["code", "review", "done"]);
	}
}

export const specCodeDriftDetector: Detector = {
	name: "spec-code-drift",
	devOnly: true,
	async run(rootDir: string): Promise<DiagnosticResult[]> {
		const results: DiagnosticResult[] = [];
		const workflowPath = join(getLetraDir(rootDir), "workflow.json");
		const specsDir = join(getLetraDir(rootDir), "specs");

		if (!existsSync(workflowPath) || !existsSync(specsDir)) return results;

		const activeStages = loadActiveStages(workflowPath);
		const specStages = loadSpecStages(workflowPath);
		const specDirs = readdirSync(specsDir, { withFileTypes: true }).filter(
			(d) => d.isDirectory() && !d.name.startsWith("_"),
		);

		for (const dir of specDirs) {
			const stage = specStages.get(dir.name);
			if (!stage || !activeStages.has(stage)) continue;

			const specFile = join(specsDir, dir.name, "spec.md");
			if (!existsSync(specFile)) continue;

			const content = readFileSync(specFile, "utf-8");
			const matches = [...content.matchAll(DONE_AC_PATTERN)];

			for (const match of matches) {
				const command = match[1].trim();
				if (!command) continue;

				const commandWords = command.split(/\s+/);
				const camelCaseName = commandWords
					.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1)))
					.join("");
				const pascalCaseName = commandWords
					.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
					.join("");

				const foundInSource = searchInSource(rootDir, [
					command,
					camelCaseName,
					pascalCaseName,
				]);

				if (!foundInSource) {
					results.push({
						id: `spec-code-drift_${dir.name}_${command.replace(/\s+/g, "-")}`,
						type: "warning",
						title: `AC "${command}" do spec ${dir.name} não encontrado no código`,
						description: `O AC "${command}" está marcado como [x] em ${dir.name}, mas o código-fonte atual não contém implementação correspondente. Pode ter sido removido ou renomeado.`,
						certainty: 0.7,
						detector: "spec-code-drift",
					});
				}
			}
		}

		return results;
	},
};

function loadSpecStages(workflowPath: string): Map<string, string> {
	const map = new Map<string, string>();
	try {
		const raw = readFileSync(workflowPath, "utf-8");
		const wf = JSON.parse(raw);
		if (!wf.items || !Array.isArray(wf.items)) return map;
		for (const item of wf.items) {
			if (item.spec && item.stage) {
				map.set(item.spec, item.stage);
			}
		}
	} catch {}
	return map;
}
