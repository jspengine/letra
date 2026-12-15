/**
 * ITEM-141 AC5: the SQLite ExperimentalWarning is silenced, by a filter on
 * `process.emitWarning`, and only that one. Runs in a fresh process: Node
 * prints the warning once per process, at the first load of the module.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { isSqliteExperimentalWarning } from "./node-sqlite.js";

describe("isSqliteExperimentalWarning", () => {
	it("matches the SQLite experimental warning, as a string or as an Error", () => {
		const text = "SQLite is an experimental feature and might change at any time";
		expect(isSqliteExperimentalWarning(text, ["ExperimentalWarning"])).toBe(true);
		expect(isSqliteExperimentalWarning(text, [{ type: "ExperimentalWarning" }])).toBe(true);
		const error = new Error(text);
		error.name = "ExperimentalWarning";
		expect(isSqliteExperimentalWarning(error, [])).toBe(true);
	});

	it("does not match other experimental warnings, nor SQLite in another kind of warning", () => {
		expect(
			isSqliteExperimentalWarning("Type Stripping is an experimental feature", [
				"ExperimentalWarning",
			]),
		).toBe(false);
		expect(isSqliteExperimentalWarning("SQLite database is old", ["DeprecationWarning"])).toBe(
			false,
		);
		expect(isSqliteExperimentalWarning("SQLite is slow", [])).toBe(false);
	});
});

/** The environment without anything that would change how Node prints warnings. */
function cleanEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => key !== "NODE_OPTIONS" && key !== "NODE_NO_WARNINGS",
		),
	);
}

describe("loading node:sqlite (ITEM-141 AC5)", () => {
	const dir = mkdtempSync(join(tmpdir(), "letra-sqlite-warning-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const module = pathToFileURL(join(import.meta.dirname, "node-sqlite.ts")).href;

	function run(body: string) {
		const script = join(dir, `script-${Math.random().toString(36).slice(2)}.mjs`);
		writeFileSync(
			script,
			`import { loadNodeSqlite } from ${JSON.stringify(module)};\n${body}\n`,
		);
		// No flag and no NODE_OPTIONS: the filter alone must do it.
		const env = cleanEnv();
		return spawnSync(process.execPath, ["--import", tsx, script], {
			encoding: "utf8",
			env,
			timeout: 60_000,
		});
	}

	it("control: without the filter Node does print the SQLite warning", () => {
		const script = join(dir, "control.mjs");
		writeFileSync(
			script,
			'import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("node:sqlite");\nawait new Promise((r) => setTimeout(r, 50));\n',
		);
		const env = cleanEnv();
		const result = spawnSync(process.execPath, [script], {
			encoding: "utf8",
			env,
			timeout: 60_000,
		});
		expect(result.stderr).toMatch(/ExperimentalWarning: SQLite/);
	}, 70_000);

	it("prints no SQLite warning, and the module works", () => {
		const result = run(`
			const { DatabaseSync } = loadNodeSqlite();
			const db = new DatabaseSync(":memory:");
			console.log(db.prepare("select 1 as one").get().one);
		`);
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe("1");
		expect(result.stderr).not.toMatch(/sqlite/i);
		expect(result.stderr).not.toMatch(/ExperimentalWarning/);
	}, 70_000);

	it("keeps every other warning visible, before and after the load", () => {
		const result = run(`
			process.emitWarning("first experimental thing", "ExperimentalWarning");
			loadNodeSqlite();
			process.emitWarning("second experimental thing", "ExperimentalWarning");
			process.emitWarning("a SQLite deprecation", "DeprecationWarning", "DEP_X");
			process.emitWarning("plain warning");
			await new Promise((resolve) => setTimeout(resolve, 50));
		`);
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("ExperimentalWarning: first experimental thing");
		expect(result.stderr).toContain("ExperimentalWarning: second experimental thing");
		expect(result.stderr).toContain("a SQLite deprecation");
		expect(result.stderr).toContain("Warning: plain warning");
		expect(result.stderr).not.toContain("SQLite is an experimental");
	}, 70_000);

	it("installs the filter once, however many times the module is loaded", () => {
		const result = run(`
			import { installSqliteWarningFilter } from ${JSON.stringify(module)};
			installSqliteWarningFilter();
			const first = process.emitWarning;
			installSqliteWarningFilter(); installSqliteWarningFilter(); loadNodeSqlite();
			console.log(first === process.emitWarning);
		`);
		expect(result.stdout.trim()).toBe("true");
	}, 70_000);
});
