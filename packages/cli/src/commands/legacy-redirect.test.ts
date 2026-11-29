import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import flowCommand from "./flow.js";
import { LEGACY_COMMAND_REDIRECTED, LEGACY_REDIRECTS } from "./legacy-redirect.js";

/** Each legacy invocation, with the arguments and options it used to take. */
const invocations: Array<[keyof typeof LEGACY_REDIRECTS, string[]]> = [
	["claim", ["claim", "ITEM-1"]],
	["release", ["release", "--item", "ITEM-1"]],
	["ac", ["ac", "ITEM-1", "1"]],
	["edit", ["edit", "--name", "Novo"]],
	["import", ["import", "workflow.json"]],
	["bind", ["bind", "--template", "flow-main", "--harness-version", "v0.2.0"]],
	["phaseTransition", ["phase-transition", "ITEM-1", "define"]],
	["phaseRun", ["phase-run", "ITEM-1"]],
	["autopilot", ["autopilot", "ITEM-1"]],
];

describe("legacy flow commands are redirected (ITEM-11 AC1)", () => {
	let root: string;
	let previousCwd: string;
	let previousExitCode: typeof process.exitCode;
	let stderr: { mock: { calls: unknown[][] } };

	beforeEach(() => {
		root = join(
			tmpdir(),
			`letra-legacy-redirect-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		mkdirSync(join(root, ".letra"), { recursive: true });
		writeFileSync(
			join(root, ".letra", "workflow.json"),
			JSON.stringify(
				{
					version: "1.0",
					name: "Legacy",
					stages: [{ id: "backlog", name: "Backlog", order: 0 }],
					items: [
						{
							id: "ITEM-1",
							description: "Keep",
							stage: "backlog",
							createdAt: "2026-01-01T00:00:00.000Z",
						},
					],
				},
				null,
				2,
			),
		);
		previousCwd = process.cwd();
		process.chdir(root);
		previousExitCode = process.exitCode;
		process.exitCode = undefined;
		stderr = vi
			.spyOn(process.stderr, "write")
			.mockImplementation(() => true) as unknown as typeof stderr;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.chdir(previousCwd);
		process.exitCode = previousExitCode;
		rmSync(root, { recursive: true, force: true });
	});

	for (const [key, argv] of invocations) {
		it(`flow ${argv[0]} exits 1, points to the domain operation and changes nothing`, async () => {
			const workflowPath = join(root, ".letra", "workflow.json");
			const before = readFileSync(workflowPath, "utf8");
			await flowCommand().parseAsync(argv, { from: "user" });
			expect(process.exitCode).toBe(1);
			const output = stderr.mock.calls.map((call) => String(call[0])).join("");
			expect(output).toContain(LEGACY_COMMAND_REDIRECTED);
			expect(output).toContain(LEGACY_REDIRECTS[key].nextCommand);
			expect(readFileSync(workflowPath, "utf8")).toBe(before);
		});
	}

	it("points every redirect to a command that exists in the CLI", () => {
		// The table is the contract the refusal teaches; a typo would teach a dead path.
		for (const redirect of Object.values(LEGACY_REDIRECTS)) {
			expect(redirect.nextCommand).toMatch(
				/^letra (operation|flow workflow|flow backlog import|flow serve)\b/,
			);
		}
	});
});
