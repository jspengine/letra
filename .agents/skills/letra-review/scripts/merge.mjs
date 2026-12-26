#!/usr/bin/env node
// Joins the stage results of a letra-review into one verdict.
// Usage: node merge.mjs <review folder>   Exit code: 0 approved, 1 rejected, 2 blocked.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { verdictProblems } from "./check-verdict.mjs";

const ALWAYS = ["quality", "main"];
const RISK_ONLY = ["state", "interruption", "inputs"];
const RESULTS = ["ok", "finding", "unchecked"];
const filled = (value) => typeof value === "string" && value.trim() !== "";
const list = (value) => (Array.isArray(value) ? value : []);

/** What is missing in one stage result; an empty list means the stage is complete. */
function stageGaps(name, value) {
	if (value === null || typeof value !== "object") return ["o resultado não é um objeto"];
	const gaps = [];
	if (value.stage !== name) gaps.push(`stage deveria ser "${name}"`);
	if (!filled(value.commit)) gaps.push("falta commit");
	const inventory = list(value.inventory);
	if (inventory.length === 0 && !filled(value.notApplicable))
		gaps.push("o inventário está vazio e notApplicable não diz por quê");
	for (const row of inventory) {
		if (
			!filled(row?.location) ||
			!filled(row?.what) ||
			!filled(row?.why) ||
			!RESULTS.includes(row?.result)
		)
			gaps.push(`linha incompleta no inventário: ${row?.location ?? "sem local"}`);
	}
	if (name === "main" && list(value.criteria).length === 0)
		gaps.push("falta a lista de critérios");
	if (name === "main" && (typeof value.risk?.applies !== "boolean" || !filled(value.risk?.why)))
		gaps.push("falta dizer em risk se o item é de risco e por quê");
	return gaps;
}

const folder = resolve(process.argv[2] ?? ".");
const gaps = [];
const stages = [];
for (const name of [...ALWAYS, ...RISK_ONLY]) {
	const file = join(folder, `${name}.json`);
	if (!existsSync(file)) {
		// Only an explicit "not a risk item" excuses the three risk stages.
		const excused =
			RISK_ONLY.includes(name) &&
			stages.some(({ value }) => value?.stage === "main" && value.risk?.applies === false);
		if (!excused) gaps.push(`${name}: a etapa não foi feita`);
		continue;
	}
	try {
		const value = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		gaps.push(...stageGaps(name, value).map((gap) => `${name}: ${gap}`));
		stages.push({ name, value });
	} catch (error) {
		gaps.push(`${name}: ${error.message}`);
	}
}

// Short and long forms of the same commit are the same commit.
const commits = [...new Set(stages.map(({ value }) => value?.commit).filter(filled))].sort(
	(a, b) => b.length - a.length,
);
if (commits.some((commit) => !commits[0].startsWith(commit)))
	gaps.push(`as etapas revisaram commits diferentes: ${commits.join(", ")}`);

/** Findings in the same file about the same criterion are one rework; each keeps its own scenario. */
function group(findings) {
	const criteriaOf = (finding) =>
		String(finding.criterion).match(/\bAC\d+\b/g) ?? [String(finding.criterion)];
	const fileOf = (finding) => String(finding.location).replace(/:\d+.*$/, "");
	const groups = [];
	for (const finding of findings) {
		const same = groups.find(
			([first]) =>
				fileOf(first) === fileOf(finding) &&
				criteriaOf(first).some((id) => criteriaOf(finding).includes(id)),
		);
		if (same) same.push(finding);
		else groups.push([finding]);
	}
	return groups;
}

const all = stages.flatMap(({ name, value }) =>
	list(value?.findings).map((finding) => ({
		...finding,
		id: `${name}-${finding?.id ?? "sem-id"}`,
	})),
);
// Only an explicit "existing" leaves the verdict: a finding without origin counts against the delivery.
const suggestions = all.filter((finding) => finding.origin === "existing");
const groups = group(all.filter((finding) => finding.origin !== "existing"));
const findings = groups.flatMap((members) =>
	members.map((finding) => ({ ...finding, group: members[0].id })),
);
// A place one stage could not probe is shown to the person at the gate, but it does not stop the item:
// what stops it is a stage not done or a criterion not checked.
const limits = stages.flatMap(({ name, value }) =>
	list(value?.inventory)
		.filter((row) => row?.result === "unchecked")
		.map((row) => `${name}: ${row.location} (${row.why})`),
);
const criteria = list(stages.find(({ name }) => name === "main")?.value?.criteria);
for (const criterion of criteria)
	if (criterion?.status === "unchecked")
		gaps.push(`critério ${criterion.id} não conferido: ${criterion.reason ?? "sem motivo"}`);
const blocking = findings.filter(
	(finding) => finding.severity === "P1" || finding.severity === "P2",
);
const unmet = criteria.filter((criterion) => criterion?.status === "unmet");
if (unmet.length > 0 && blocking.length === 0)
	gaps.push(
		`critério descumprido sem achado: ${unmet.map((criterion) => criterion.id).join(", ")}`,
	);

const verdict = {
	verdict: blocking.length > 0 ? "rejected" : gaps.length > 0 ? "blocked" : "approved",
	item: stages.map(({ value }) => value?.item).find(filled) ?? "desconhecido",
	commit: commits[0] ?? "desconhecido",
	criteria,
	findings,
	suggestions,
	limits,
	blockedReason: blocking.length === 0 && gaps.length > 0 ? gaps.join("; ") : null,
	gaps,
};
const problems = verdictProblems(verdict);
if (problems.length > 0 && verdict.verdict !== "rejected") {
	verdict.verdict = "blocked";
	verdict.blockedReason = [...gaps, ...problems].join("; ");
}

const names = { approved: "aprovado", rejected: "reprovado", blocked: "bloqueado" };
const describe = (finding) => [
	`\`${finding.location}\` (${finding.id})`,
	"",
	String(finding.scenario),
	"",
	`Prova (${finding.proof === "reproduced" ? "reproduzida" : "por leitura"}): ${finding.evidence}`,
	"",
	`Encerra quando: ${finding.acceptance}`,
	"",
];
const worst = (members) => members.map((finding) => finding.severity).sort()[0];
const report = [
	`# Revisão de ${verdict.item}: ${names[verdict.verdict]}`,
	"",
	`Commit revisado: \`${verdict.commit}\``,
	"",
	"## Achados da entrega",
	"",
	...(groups.length
		? groups.flatMap((members) => [
				`### ${worst(members)} · ${members[0].criterion} · ${members[0].id}`,
				"",
				...members.flatMap(describe),
			])
		: ["Nenhum.", ""]),
	"## Defeitos que já existiam",
	"",
	...(suggestions.length
		? [
				"Não reprovam esta entrega. Uma pessoa decide se viram itens.",
				"",
				...suggestions.flatMap((finding) => [
					`### ${finding.severity} · ${finding.criterion}`,
					"",
					...describe(finding),
				]),
			]
		: ["Nenhum.", ""]),
	"## O que falta para concluir a revisão",
	"",
	...([...gaps, ...problems].length
		? [...gaps, ...problems].map((gap) => `- ${gap}`)
		: ["Nada."]),
	"",
	"## Lugares examinados sem prova completa",
	"",
	...(limits.length ? limits.map((limit) => `- ${limit}`) : ["Nenhum."]),
	"",
	"## O que foi examinado",
	"",
	...stages.map(
		({ name, value }) =>
			`- ${name}: ${list(value?.inventory).length || `não se aplica (${value?.notApplicable ?? "sem motivo"})`}`,
	),
	"",
	"```json",
	JSON.stringify(verdict, null, 2),
	"```",
	"",
].join("\n");
writeFileSync(join(folder, "verdict.json"), `${JSON.stringify(verdict, null, 2)}\n`);
writeFileSync(join(folder, "report.md"), report);
console.log(
	`${verdict.verdict}: ${groups.length} achados, ${suggestions.length} sugestões, ${gaps.length} pendências, ${limits.length} limites. Relatório em ${join(folder, "report.md")}`,
);
process.exitCode = { approved: 0, rejected: 1, blocked: 2 }[verdict.verdict];
