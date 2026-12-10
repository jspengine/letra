/**
 * ITEM-140 AC4: `letra inspect` and `letra export` read through the store
 * interface, so they answer the same with the file adapter and with the
 * in-memory one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { auditEntry, runFor, workflowWith } from "../storage/contract/store-contract.js";
import { createMemoryStore, operationalStore, useOperationalStore } from "../storage/index.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";
import { exportCommand, exportState, inspectCommand, inspectState } from "./inspect.js";

const NOW = Date.parse("2026-12-10T12:10:00.000Z");
const adapters: Array<[string, () => () => void]> = [
	["files", () => () => {}],
	["memory", () => useOperationalStore(() => createMemoryStore())],
];

describe.each(adapters)(
	"letra inspect / export through the %s adapter (ITEM-140 AC4)",
	(_name, install) => {
		const cleanups: Array<() => void> = [];
		afterEach(() => {
			vi.restoreAllMocks();
			for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		});

		function seeded(): string {
			const root = mkdtempSync(join(tmpdir(), "letra-inspect-"));
			useWorkspaceFixture(root);
			cleanups.push(() => rmSync(root, { recursive: true, force: true }));
			cleanups.push(install());
			operationalStore(root).apply({
				decide: () => ({
					result: null,
					workflow: workflowWith([
						{ claimedBy: "agent:a", claimExpiresAt: "2026-12-10T13:00:00.000Z" },
						{ claimedBy: "agent:b", claimExpiresAt: "2026-12-10T12:00:00.000Z" },
					]),
					runs: [runFor("ITEM-1")],
					audit: [auditEntry("log-1")],
				}),
			});
			return root;
		}

		it("inspect reports the revision, the live claims only, Runs and audit", () => {
			const root = seeded();
			expect(inspectState(root, NOW)).toEqual({
				revision: operationalStore(root).read().revision,
				workflow: { name: "Contract", stages: 2, items: 2 },
				claims: [
					{
						itemId: "ITEM-1",
						claimedBy: "agent:a",
						expiresAt: "2026-12-10T13:00:00.000Z",
					},
				],
				runs: { total: 1, active: 1 },
				audit: {
					entries: 1,
					last: {
						timestamp: "2026-12-10T12:00:00.000Z",
						action: "decision",
						itemId: "ITEM-1",
					},
				},
			});
		});

		it("export carries the whole state with its revision, and the audit on request", () => {
			const root = seeded();
			const snapshot = operationalStore(root).read();
			const exported = exportState(root, { audit: true });
			expect(exported).toEqual({
				schemaVersion: 1,
				revision: snapshot.revision,
				workflow: snapshot.workflow,
				runs: snapshot.runs,
				audit: [auditEntry("log-1")],
			});
			expect(exportState(root)).not.toHaveProperty("audit");
		});

		it("the commands print the same through the CLI", async () => {
			const root = seeded();
			const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
			const printed: string[] = [];
			vi.spyOn(console, "log").mockImplementation((value: unknown) => {
				printed.push(String(value));
			});
			await exportCommand().parseAsync(["--minified"], { from: "user" });
			await inspectCommand().parseAsync(["--json"], { from: "user" });
			cwd.mockRestore();
			expect(JSON.parse(printed[0] as string)).toEqual(exportState(root));
			expect(JSON.parse(printed[1] as string).revision).toBe(
				operationalStore(root).read().revision,
			);
		});
	},
);
