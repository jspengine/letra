/**
 * ITEM-141 AC5: the one place that loads `node:sqlite`.
 *
 * Node 22/24 print `ExperimentalWarning: SQLite is an experimental feature`
 * the first time the module loads. The package silences exactly that warning,
 * by filtering `process.emitWarning` (no `NODE_OPTIONS`, no flag), and leaves
 * every other warning, experimental or not, as Node prints it. The filter is
 * installed before the first `require("node:sqlite")`, and the module is only
 * ever required here, lazily, so a Node without it (older than 22.13) fails at
 * the startup check and never reaches this line.
 */
import { createRequire } from "node:module";

type EmitWarning = typeof process.emitWarning;
type SqliteModule = typeof import("node:sqlite");

function warningType(args: unknown[]): string | undefined {
	const first = args[0];
	if (typeof first === "string") return first;
	if (first && typeof first === "object") {
		const type = (first as { type?: unknown }).type;
		return typeof type === "string" ? type : undefined;
	}
	return undefined;
}

/** True for the ExperimentalWarning that names SQLite, and for nothing else. */
export function isSqliteExperimentalWarning(warning: unknown, rest: unknown[]): boolean {
	const type = warning instanceof Error && warning.name ? warning.name : undefined;
	const declared = warningType(rest) ?? type;
	if (declared !== "ExperimentalWarning") return false;
	const message = typeof warning === "string" ? warning : (warning as Error | undefined)?.message;
	return typeof message === "string" && /sqlite/i.test(message);
}

const FILTER_MARK = Symbol.for("letra.sqliteWarningFilter");

/** Wraps `process.emitWarning` once; a second call changes nothing. */
export function installSqliteWarningFilter(): void {
	const current = process.emitWarning as EmitWarning & { [FILTER_MARK]?: true };
	if (current[FILTER_MARK]) return;
	const original = current;
	const filtered = function (this: unknown, warning: unknown, ...rest: unknown[]) {
		if (isSqliteExperimentalWarning(warning, rest)) return;
		return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
	} as EmitWarning & { [FILTER_MARK]?: true };
	filtered[FILTER_MARK] = true;
	process.emitWarning = filtered;
}

let sqlite: SqliteModule | undefined;

/** `node:sqlite`, loaded on first use with the warning filter already in place. */
export function loadNodeSqlite(): SqliteModule {
	if (!sqlite) {
		installSqliteWarningFilter();
		sqlite = createRequire(import.meta.url)("node:sqlite") as SqliteModule;
	}
	return sqlite;
}
