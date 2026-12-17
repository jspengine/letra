/**
 * ITEM-154 R1 (AC2 of the review): the report the command prints and the audit it
 * writes name the backup relative to the data folder. Checked on the real output of
 * `letra workspace migrate-state --apply`, with no redaction made by the test.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import workspaceCommand from "../commands/workspace.js";
import { workflowWith } from "./contract/store-contract.js";
import { createSqliteStore } from "./sqlite/sqlite-store.js";

// Only who may run it is stubbed: a human at a local terminal. The migration is real.
vi.mock("../identity/agent-runtime.js", () => ({
	detectAgentRuntime: () => null,
	resolveCliActor: () => "human:local",
}));
vi.mock("../identity/guard.js", () => ({ requireLocalHumanStrict: () => null }));

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Every spelling of the absolute path a report could carry (raw, JSON-escaped, forward slashes). */
function spellings(path: string): string[] {
	return [path, JSON.stringify(path).slice(1, -1), path.replaceAll("\\", "/")];
}

it("the printed report and the audit name the backup without the machine's path", async () => {
	const root = mkdtempSync(join(tmpdir(), "letra-state-command-"));
	roots.push(root);
	writeFileSync(
		join(root, "workspace.json"),
		JSON.stringify({ id: "ws-command", name: "command", folders: [] }),
	);
	writeFileSync(join(root, "workflow.json"), JSON.stringify(workflowWith([{ id: "ITEM-1" }])));
	vi.spyOn(process, "cwd").mockReturnValue(root);
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});
	vi.spyOn(console, "error").mockImplementation((line: unknown) => {
		printed.push(String(line));
	});

	await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });

	const output = printed.join("\n");
	const report = JSON.parse(output);
	expect(report.message).toBe("migração concluída");
	expect(report.backup).toMatch(/^migration-backup-[0-9a-f-]{36}$/);
	expect(readFileSync(join(root, report.backup, "workflow.json"))).toEqual(
		readFileSync(join(root, "legacy-0.15/workflow.json")),
	);
	for (const spelling of spellings(root)) expect(output).not.toContain(spelling);

	const store = createSqliteStore(join(root, "letra.db"));
	try {
		const audit = store.audit().find((e) => e.action === "workspace_state_migrated");
		expect(audit?.details).toMatchObject({ actor: "human:local", backup: report.backup });
		const stored = JSON.stringify([
			audit,
			store.readDocument("migrations/state-0.15-to-0.16.json"),
		]);
		for (const spelling of spellings(root)) expect(stored).not.toContain(spelling);
	} finally {
		store.close();
	}
	// Nothing of the database file itself either: the report is stored there too.
	const database = readFileSync(join(root, "letra.db"));
	for (const spelling of spellings(root)) expect(database.includes(spelling)).toBe(false);
});
