#!/usr/bin/env node
// Checks the verdict block that closes a letra-review report.
// Usage: node check-verdict.mjs <report.md>   Exit code: 0 valid, 1 invalid.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERDICTS = ["approved", "rejected", "blocked"];
const STATUSES = ["met", "unmet", "accepted-pending", "unchecked"];
const SEVERITIES = ["P1", "P2", "P3"];
const PROOFS = ["reproduced", "static"];
const FINDING_FIELDS = ["id", "criterion", "location", "scenario", "evidence", "acceptance"];

const filled = (value) => typeof value === "string" && value.trim() !== "";

/** Reads the last fenced json block of the report. */
export function extractVerdict(report) {
	const blocks = [...report.matchAll(/```json\s*\r?\n([\s\S]*?)```/g)];
	if (blocks.length === 0)
		throw new Error("O relatório não tem um bloco ```json com o veredito.");
	return JSON.parse(blocks.at(-1)[1]);
}

/** Returns the problems found; an empty list means the verdict is valid. */
export function verdictProblems(value) {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return ["O bloco precisa ser um objeto."];
	const problems = [];
	if (!VERDICTS.includes(value.verdict))
		problems.push(`verdict precisa ser um de: ${VERDICTS.join(", ")}.`);
	for (const field of ["item", "commit"])
		if (!filled(value[field])) problems.push(`Falta ${field}.`);
	const criteria = Array.isArray(value.criteria) ? value.criteria : [];
	const findings = Array.isArray(value.findings) ? value.findings : [];
	if (!Array.isArray(value.findings))
		problems.push("findings precisa ser uma lista, mesmo vazia.");
	if (criteria.length === 0 && value.verdict !== "blocked")
		problems.push("criteria precisa listar todos os critérios.");
	for (const criterion of criteria) {
		if (!filled(criterion?.id) || !STATUSES.includes(criterion?.status))
			problems.push(
				`Critério ${criterion?.id ?? "sem id"}: status precisa ser um de: ${STATUSES.join(", ")}.`,
			);
		else if (criterion.status === "unchecked" && !filled(criterion.reason))
			problems.push(
				`Critério ${criterion.id}: unchecked exige reason. Confira o critério ou diga o que impediu.`,
			);
	}
	for (const finding of findings) {
		const name = `Achado ${finding?.id ?? "sem id"}`;
		for (const field of FINDING_FIELDS)
			if (!filled(finding?.[field])) problems.push(`${name}: falta ${field}.`);
		if (!SEVERITIES.includes(finding?.severity))
			problems.push(`${name}: severity precisa ser P1, P2 ou P3.`);
		if (!PROOFS.includes(finding?.proof))
			problems.push(`${name}: proof precisa ser reproduced ou static.`);
	}
	const blocking = findings.filter(
		(finding) => finding?.severity === "P1" || finding?.severity === "P2",
	);
	if (value.verdict === "rejected" && blocking.length === 0)
		problems.push("rejected exige pelo menos um achado P1 ou P2.");
	if (value.verdict === "approved") {
		if (blocking.length > 0) problems.push("approved não combina com achado P1 ou P2.");
		const open = criteria.filter((criterion) =>
			["unmet", "unchecked"].includes(criterion?.status),
		);
		if (open.length > 0)
			problems.push(
				`approved com critério em aberto: ${open.map((criterion) => criterion.id).join(", ")}.`,
			);
	}
	if (value.verdict === "blocked" && !filled(value.blockedReason))
		problems.push("blocked exige blockedReason.");
	return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	try {
		const problems = verdictProblems(extractVerdict(readFileSync(process.argv[2], "utf8")));
		for (const problem of problems) console.error(problem);
		if (problems.length === 0) console.log("Veredito válido.");
		process.exitCode = problems.length === 0 ? 0 : 1;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
