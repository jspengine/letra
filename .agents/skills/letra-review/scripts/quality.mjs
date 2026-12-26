#!/usr/bin/env node
// Stage "quality": typecheck, Biome and tests, compared with the base. No model involved.
// Usage: node quality.mjs --base <commit> --out <review folder> [--item ITEM-1] [--known-failures a,b] [--tests <path> ...]
// Run it at the root of the reviewed checkout, with the dependencies installed.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name) => {
	const at = args.indexOf(`--${name}`);
	return at < 0 ? undefined : args[at + 1];
};
const testsAt = args.indexOf("--tests");
const tests = testsAt < 0 ? [] : args.slice(testsAt + 1);
const base = option("base");
const out = option("out");
if (!base || !out) {
	console.error("Informe --base <commit> e --out <pasta da revisão>.");
	process.exit(2);
}

const root = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), "letra-review-"));
const env = { ...process.env, HOME: scratch, USERPROFILE: scratch };
const git = (...rest) =>
	execFileSync("git", ["-c", "core.quotePath=false", ...rest], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});
const node = (script, rest, extra = {}) =>
	spawnSync(process.execPath, [join(root, "node_modules", ...script), ...rest], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 1 << 28,
		env,
		...extra,
	});
const BIOME = join(root, "node_modules", "@biomejs", "biome", "bin", "biome");
const npm = (rest) =>
	spawnSync("npm", rest, {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 1 << 28,
		env,
		shell: process.platform === "win32",
	});
const toLf = (text) => text.replaceAll("\r\n", "\n");

const inventory = [];
const findings = [];
const record = (location, what, result, why) => inventory.push({ location, what, result, why });
function report(location, scenario, evidence, acceptance) {
	const id = `Q${findings.length + 1}`;
	findings.push({
		id,
		severity: "P2",
		origin: "delivery",
		criterion: "qualidade",
		location,
		scenario,
		proof: "reproduced",
		evidence,
		acceptance,
	});
	return id;
}

/** Changed files Biome can read, with the path each one had in the base. */
function changedFiles() {
	return git("diff", "--name-status", "-M", "--diff-filter=AMR", base, "HEAD")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [status, from, to] = line.split("\t");
			return { path: to ?? from, before: status === "A" ? null : from };
		})
		.filter((file) => /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonc)$/.test(file.path));
}

/** Lines of `text` that differ from `other`, 1-based. */
function changedLines(text, other) {
	const [left, right] = [join(scratch, "left"), join(scratch, "right")];
	writeFileSync(left, other);
	writeFileSync(right, text);
	const diff = spawnSync("git", ["diff", "--no-index", "-U0", left, right], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	}).stdout;
	const lines = new Set();
	for (const [, start, count] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm))
		for (let index = 0; index < Number(count ?? 1); index++) lines.add(Number(start) + index);
	return lines;
}

/** Lint and import errors. The line text identifies each one, so a moved line is not reported as new. */
function lintErrors(paths, cwd) {
	const errors = [];
	for (let at = 0; at < paths.length; at += 40) {
		const run = spawnSync(
			process.execPath,
			[
				BIOME,
				"check",
				"--formatter-enabled=false",
				"--reporter=json",
				"--max-diagnostics=2000",
				"--diagnostic-level=error",
				...paths.slice(at, at + 40),
			],
			{ cwd, encoding: "utf8", maxBuffer: 1 << 28, env },
		);
		const start = run.stdout.indexOf("{");
		if (start < 0)
			throw new Error(`O Biome não respondeu: ${(run.stderr || run.stdout).slice(0, 400)}`);
		for (const { category, location } of JSON.parse(run.stdout.slice(start)).diagnostics) {
			const path = location?.path?.file?.replaceAll("\\", "/").replace(/^\.\//, "");
			if (!path) continue;
			const source = readFileSync(join(cwd, path));
			const offset = location.span?.[0] ?? 0;
			const line = source.subarray(0, offset).toString("utf8").split("\n").length;
			errors.push({
				path,
				line,
				rule: category,
				text: source.toString("utf8").split("\n")[line - 1]?.trim() ?? "",
			});
		}
	}
	return errors;
}

function checkBiome() {
	const files = changedFiles();
	// Both trees are exported with LF, so the line endings of a Windows checkout do not count as errors.
	const trees = {};
	for (const [name, commit] of [
		["base", base],
		["head", "HEAD"],
	]) {
		trees[name] = join(scratch, name);
		mkdirSync(trees[name]);
		git(
			"-c",
			"core.autocrlf=false",
			"archive",
			"--format=tar",
			"-o",
			join(scratch, `${name}.tar`),
			commit,
		);
		execFileSync("tar", ["-xf", `${name}.tar`, "-C", name], { cwd: scratch });
	}
	const known = new Map();
	for (const error of lintErrors(
		files.filter((file) => file.before).map((file) => file.before),
		trees.base,
	)) {
		const key = `${error.path}|${error.rule}|${error.text}`;
		known.set(key, (known.get(key) ?? 0) + 1);
	}
	const beforeOf = new Map(files.map((file) => [file.path, file.before]));
	const fresh = [];
	for (const error of lintErrors(
		files.map((file) => file.path),
		trees.head,
	)) {
		const key = `${beforeOf.get(error.path)}|${error.rule}|${error.text}`;
		const left = known.get(key) ?? 0;
		if (left > 0) {
			known.set(key, left - 1);
			continue;
		}
		fresh.push(`${error.path}:${error.line} (${error.rule})`);
	}
	for (const { path, before } of files) {
		const text = toLf(readFileSync(join(trees.head, path), "utf8"));
		const formatted = spawnSync(
			process.execPath,
			[BIOME, "format", `--stdin-file-path=${path}`],
			{ cwd: trees.head, input: text, encoding: "utf8", maxBuffer: 1 << 28, env },
		);
		if (formatted.status !== 0 || formatted.stdout === "" || formatted.stdout === text)
			continue;
		const added = changedLines(
			text,
			before ? toLf(readFileSync(join(trees.base, before), "utf8")) : "",
		);
		const wrong = [...changedLines(text, formatted.stdout)].filter((line) => added.has(line));
		if (wrong.length === 0) continue;
		fresh.push(`${path}:${wrong[0]} (format)`);
	}
	// One finding for all of them: they are fixed together, in one command.
	const id =
		fresh.length === 0
			? ""
			: report(
					fresh[0].split(" ")[0],
					`O Biome acusa ${fresh.length} erros que não existiam na base.`,
					fresh.join("\n"),
					"Os arquivos alterados passam no Biome sem erro novo em relação à base.",
				);
	record(
		"biome",
		`${files.length} arquivos alterados, comparados com a base`,
		id ? "finding" : "ok",
		id || "nenhum erro novo",
	);
}

function checkTypes() {
	const run = npm(["run", "typecheck"]);
	if (run.status === 0) return record("typecheck", "npm run typecheck", "ok", "saída 0");
	const id = report(
		"typecheck",
		"O typecheck falha na entrega.",
		(run.stdout + run.stderr)
			.split("\n")
			.filter((line) => /error/i.test(line))
			.slice(0, 10)
			.join("\n") || `saída ${run.status}`,
		"npm run typecheck termina com saída 0.",
	);
	record("typecheck", "npm run typecheck", "finding", id);
}

function vitest(paths, extra = []) {
	const file = join(scratch, `tests-${Date.now()}.json`);
	const run = node(
		["vitest", "vitest.mjs"],
		["run", "--reporter=json", `--outputFile=${file}`, ...extra, ...paths],
		{ cwd: join(root, "packages", "cli") },
	);
	if (!existsSync(file))
		throw new Error(`O Vitest não terminou: ${(run.stderr || run.stdout).slice(-400)}`);
	const result = JSON.parse(readFileSync(file, "utf8"));
	return {
		total: result.numTotalTests,
		failed: result.testResults
			.filter((entry) => entry.status === "failed")
			.map((entry) =>
				relative(join(root, "packages", "cli"), entry.name).replaceAll("\\", "/"),
			),
	};
}

function checkTests() {
	const first = vitest(tests);
	// A test that only fails under load is not a regression: try the failing files again, alone.
	const failed = first.failed.length
		? vitest(first.failed, ["--maxWorkers=1", "--minWorkers=1"]).failed
		: [];
	if (failed.length === 0)
		return record(
			"tests",
			`${first.total} testes`,
			"ok",
			first.failed.length
				? `passaram sozinhos na segunda vez: ${first.failed.join(", ")}`
				: "todos passaram",
		);
	const knownFailures = (option("known-failures") ?? "").split(",").filter(Boolean);
	const fresh = failed.filter((path) => !knownFailures.some((known) => path.includes(known)));
	for (const path of fresh)
		report(
			`packages/cli/${path}`,
			"O teste falha de novo quando roda sozinho.",
			`vitest run ${path} --maxWorkers=1`,
			"O teste passa, ou a mesma falha é demonstrada na base.",
		);
	record(
		"tests",
		`${first.total} testes`,
		fresh.length ? "finding" : "ok",
		fresh.length
			? `falharam: ${fresh.join(", ")}`
			: `só falhas já conhecidas: ${failed.join(", ")}`,
	);
}

try {
	for (const [name, check] of [
		["biome", checkBiome],
		["typecheck", checkTypes],
		["tests", checkTests],
	]) {
		try {
			check();
		} catch (error) {
			record(name, name, "unchecked", error instanceof Error ? error.message : String(error));
		}
	}
	mkdirSync(resolve(out), { recursive: true });
	const result = {
		stage: "quality",
		item: option("item") ?? "",
		commit: git("rev-parse", "HEAD").trim(),
		inventory,
		criteria: [],
		findings,
		notApplicable: null,
	};
	writeFileSync(join(resolve(out), "quality.json"), `${JSON.stringify(result, null, 2)}\n`);
	for (const line of inventory) console.log(`${line.location}: ${line.result} (${line.why})`);
} finally {
	rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
}
