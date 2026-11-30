import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Command } from "commander";
import backupsCommand from "./commands/backups.js";
import { saveWorkflow, type Workflow } from "./commands/flow-init.js";
import { DEFAULT_BACKUP_RETENTION, pruneWorkflowBackups } from "./workflow-backups.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): { root: string; dataDir: string; backups: string } {
	const root = mkdtempSync(join(tmpdir(), "letra-backups-"));
	roots.push(root);
	const dataDir = join(root, ".letra");
	mkdirSync(dataDir, { recursive: true });
	return { root, dataDir, backups: join(dataDir, "backups") };
}

function workflow(revision: number): Workflow {
	return {
		version: "1.0",
		name: `Backups ${revision}`,
		createdAt: "2026-11-30T00:00:00.000Z",
		updatedAt: "2026-11-30T00:00:00.000Z",
		stages: [],
		items: [],
		tools: [],
	};
}

/** The 337 backups the real workspace already holds, in the pre-ITEM-88 naming. */
function legacyBackups(dir: string, count: number): string[] {
	mkdirSync(dir, { recursive: true });
	const names: string[] = [];
	for (let index = 0; index < count; index++) {
		const name = `workflow-2026-11-${String(1 + Math.floor(index / 24)).padStart(2, "0")}T${String(index % 24).padStart(2, "0")}-00-00-000Z.json`;
		writeFileSync(join(dir, name), `{"legacy":${index}}`);
		names.push(name);
	}
	return names;
}

describe("AC8: backups retention", () => {
	it("keeps 20 backups by default", () => {
		expect(DEFAULT_BACKUP_RETENTION).toBe(20);
	});

	it("keeps at most 20 workflow backups after more than 20 writes", () => {
		const ws = workspace();
		for (let index = 0; index < 30; index++) saveWorkflow(ws.root, workflow(index));
		const files = readdirSync(ws.backups).filter((name) => name.startsWith("workflow-"));
		// The first write has nothing to back up, so 29 backups were taken and 20 remain.
		expect(files).toHaveLength(20);
	});

	it("never deletes backups that already existed before the rotation", () => {
		const ws = workspace();
		const legacy = legacyBackups(ws.backups, 40);
		for (let index = 0; index < 30; index++) saveWorkflow(ws.root, workflow(index));
		const files = readdirSync(ws.backups);
		for (const name of legacy) expect(files).toContain(name);
		expect(files.filter((name) => !legacy.includes(name))).toHaveLength(20);
	});

	it("prune --dry-run lists what would remain and what would go, and deletes nothing", () => {
		const ws = workspace();
		const legacy = legacyBackups(ws.backups, 337);
		const result = pruneWorkflowBackups(ws.root, { keep: 20, dryRun: true });
		expect(result.dryRun).toBe(true);
		expect(result.kept).toHaveLength(20);
		expect(result.removed).toHaveLength(317);
		// Keeps the newest by name (the timestamp).
		expect(result.kept).toEqual([...legacy].sort().slice(-20));
		expect(readdirSync(ws.backups)).toHaveLength(337);
	});

	it("prune removes the older backups only when asked, and leaves the migration backup alone", () => {
		const ws = workspace();
		legacyBackups(ws.backups, 50);
		writeFileSync(
			join(ws.backups, "workflow-pre-snapshot-migration-2026-11-30T00-00-00-000Z.json"),
			"{}",
		);
		const result = pruneWorkflowBackups(ws.root, { keep: 20 });
		expect(result.dryRun).toBe(false);
		expect(result.removed).toHaveLength(30);
		expect(readdirSync(ws.backups)).toHaveLength(21);
		expect(
			existsSync(
				join(ws.backups, "workflow-pre-snapshot-migration-2026-11-30T00-00-00-000Z.json"),
			),
		).toBe(true);
	});

	it("the command prints the plan on --dry-run and does not touch the files", async () => {
		const ws = workspace();
		legacyBackups(ws.backups, 25);
		const lines: string[] = [];
		const original = console.log;
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		const previous = process.cwd();
		try {
			process.chdir(ws.root);
			const program = new Command().addCommand(backupsCommand());
			await program.parseAsync(["node", "letra", "backups", "prune", "--dry-run"]);
		} finally {
			process.chdir(previous);
			console.log = original;
		}
		expect(lines.join("\n")).toMatch(/dry-run/i);
		expect(readdirSync(ws.backups)).toHaveLength(25);
	});
});
