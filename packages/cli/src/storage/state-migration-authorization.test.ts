/**
 * ITEM-154 security T1: `letra workspace migrate-state --apply` with the identity
 * guards as they are (no mocks): an agent runtime is refused before anything is
 * written, and the data folder stays byte for byte as it was.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import workspaceCommand from "../commands/workspace.js";
import { workflowWith } from "./contract/store-contract.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MARKERS = [
	"AI_AGENT",
	"CLAUDECODE",
	"CODEX_SANDBOX",
	"CODEX_SANDBOX_NETWORK_DISABLED",
	"CURSOR_AGENT",
];

function tree(root: string): Record<string, string> {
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

it.each([
	["CLAUDECODE", "1"],
	["CODEX_SANDBOX", "seatbelt"],
	["CURSOR_AGENT", "1"],
	["AI_AGENT", "some-agent_1-0_agent"],
])(
	"an agent runtime (%s) is refused with HUMAN_REQUIRED, and nothing is written",
	async (marker, value) => {
		const root = mkdtempSync(join(tmpdir(), "letra-state-auth-"));
		roots.push(root);
		writeFileSync(
			join(root, "workspace.json"),
			JSON.stringify({ id: "ws-auth", name: "auth", folders: [] }),
		);
		writeFileSync(
			join(root, "workflow.json"),
			JSON.stringify(workflowWith([{ id: "ITEM-1" }])),
		);
		mkdirSync(join(root, "runtime"));
		writeFileSync(
			join(root, "runtime/runs.json"),
			JSON.stringify({ schemaVersion: 1, runs: [] }),
		);
		for (const name of MARKERS) vi.stubEnv(name, "");
		vi.stubEnv(marker, value);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		const printed: string[] = [];
		vi.spyOn(console, "log").mockImplementation(
			(line: unknown) => void printed.push(String(line)),
		);
		vi.spyOn(console, "error").mockImplementation(
			(line: unknown) => void printed.push(String(line)),
		);
		const before = tree(root);
		const exitCode = process.exitCode;
		try {
			await workspaceCommand().parseAsync(["migrate-state", "--apply"], { from: "user" });
			expect(process.exitCode).toBe(1);
			expect(JSON.parse(printed.join("\n"))).toMatchObject({
				outcome: "rejected",
				humanRequired: true,
				reasonCode: "HUMAN_REQUIRED",
			});
			expect(tree(root)).toEqual(before);
		} finally {
			process.exitCode = exitCode;
		}
	},
);
