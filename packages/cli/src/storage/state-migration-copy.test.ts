import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { applyStateMigration, previewStateMigration } from "./state-migration.js";
/** The report goes into the repository: the temporary path of the copy is not recorded. */
function redactCopyPath(report: string, copy: string): string {
	return report
		.split(JSON.stringify(copy).slice(1, -1))
		.join("<isolated-copy>")
		.split(copy)
		.join("<isolated-copy>");
}
function hashes(root: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => {
				const path = join(e.parentPath, e.name);
				return [
					path.slice(root.length),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				];
			}),
	);
}
it.skipIf(!process.env.LETRA_MIGRATION_COPY_SOURCE)(
	"AC6: prova em cópia isolada, sem modificar o workspace original",
	() => {
		const original = process.env.LETRA_MIGRATION_COPY_SOURCE!;
		const isolated = mkdtempSync(join(tmpdir(), "letra-migration-copy-"));
		const copy = join(isolated, "home/.letra/workspaces/copy");
		const before = hashes(original);
		cpSync(original, copy, { recursive: true });
		// A cópia mantém claims e leases; o relógio do teste os considera expirados.
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2100, 0, 1));
		let preview: ReturnType<typeof previewStateMigration> | undefined;
		try {
			preview = previewStateMigration(copy);
			const migrated = applyStateMigration(copy, "agent:codex-migration-test");
			for (const entity of Object.values(migrated.entities))
				expect(entity.destination).toEqual(entity.source);
			expect(migrated.entities).toEqual(preview.entities);
			expect(hashes(original)).toEqual(before);
			expect(existsSync(join(copy, "legacy-0.15/workflow.json"))).toBe(true);
			const output = process.env.LETRA_MIGRATION_COPY_REPORT;
			if (output)
				writeFileSync(
					output,
					redactCopyPath(
						JSON.stringify(
							{
								originalUnchanged: true,
								claimsExpiredByTestClock: "2100-01-01",
								...migrated,
							},
							null,
							2,
						),
						copy,
					),
				);
		} catch (error) {
			const output = process.env.LETRA_MIGRATION_COPY_REPORT;
			if (output)
				writeFileSync(
					output,
					JSON.stringify(
						{
							outcome: "rejected",
							originalUnchanged:
								JSON.stringify(hashes(original)) === JSON.stringify(before),
							reason:
								error instanceof Error
									? error.message.replace(copy, "<isolated-copy>")
									: String(error),
							preview,
						},
						null,
						2,
					),
				);
			throw error;
		} finally {
			clock.mockRestore();
			rmSync(isolated, { recursive: true, force: true });
		}
	},
	120000,
);
