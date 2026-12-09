/**
 * ITEM-93 AC2: the usage hook is opt-in, idempotent and removable, and it never
 * touches the rest of `.claude/settings.json`. Every test works in a temp dir.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBenchFixture } from "../bench/fixture.js";
import { applyUsageHook, USAGE_HOOK_COMMAND } from "./claude-settings.js";
import { applyUsageHookOption, syncNow } from "../commands/sync.js";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(settings?: unknown): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), "letra-claude-settings-"));
	useWorkspaceFixture(dir);
	dirs.push(dir);
	const file = join(dir, ".claude", "settings.json");
	if (settings !== undefined) {
		mkdirSync(join(dir, ".claude"), { recursive: true });
		writeFileSync(
			file,
			typeof settings === "string" ? settings : `${JSON.stringify(settings, null, 2)}\n`,
		);
	}
	return { dir, file };
}

const userSettings = {
	permissions: { allow: ["Bash(npm test)"] },
	env: { FOO: "bar" },
	hooks: {
		Stop: [{ hooks: [{ type: "command", command: "echo user-stop" }] }],
		PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
	},
};

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const ours = (settings: any, event: string) =>
	(settings.hooks?.[event] ?? []).filter((group: any) =>
		group.hooks?.some((hook: any) => hook.command === USAGE_HOOK_COMMAND),
	);

describe("usage hook in .claude/settings.json (AC2)", () => {
	it("installs Stop and SubagentStop, creating the file when absent", () => {
		const { dir, file } = project();
		const result = applyUsageHook(dir, "install");
		expect(result).toMatchObject({ changed: true, path: file });
		const settings = read(file);
		expect(ours(settings, "Stop")).toHaveLength(1);
		expect(ours(settings, "SubagentStop")).toHaveLength(1);
		expect(ours(settings, "Stop")[0].hooks[0]).toMatchObject({
			type: "command",
			command: "letra log usage",
		});
	});

	it("is idempotent: repeating changes nothing", () => {
		const { dir, file } = project(userSettings);
		applyUsageHook(dir, "install");
		const once = readFileSync(file, "utf8");
		const second = applyUsageHook(dir, "install");
		expect(second.changed).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(once);
		expect(ours(read(file), "Stop")).toHaveLength(1);
	});

	it("keeps every other key and hook of the file, on install and on remove", () => {
		const { dir, file } = project(userSettings);
		applyUsageHook(dir, "install");
		const installed = read(file);
		expect(installed.permissions).toEqual(userSettings.permissions);
		expect(installed.env).toEqual(userSettings.env);
		expect(installed.hooks.PreToolUse).toEqual(userSettings.hooks.PreToolUse);
		expect(installed.hooks.Stop[0]).toEqual(userSettings.hooks.Stop[0]);

		const removed = applyUsageHook(dir, "remove");
		expect(removed.changed).toBe(true);
		expect(read(file)).toEqual(userSettings);
	});

	it("removing when the hook is absent changes nothing, and a missing file is not created", () => {
		const { dir, file } = project(userSettings);
		const before = readFileSync(file, "utf8");
		expect(applyUsageHook(dir, "remove").changed).toBe(false);
		expect(readFileSync(file, "utf8")).toBe(before);

		const empty = project();
		expect(applyUsageHook(empty.dir, "remove").changed).toBe(false);
		expect(existsSync(empty.file)).toBe(false);
	});

	it("refuses a file that is not plain JSON instead of rewriting it", () => {
		const { dir, file } = project('{ // comment\n "env": {} }');
		const before = readFileSync(file, "utf8");
		expect(() => applyUsageHook(dir, "install")).toThrow(/not plain JSON/);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("dry-run reports the change without writing", () => {
		const { dir, file } = project();
		expect(applyUsageHook(dir, "install", { dryRun: true }).changed).toBe(true);
		expect(existsSync(file)).toBe(false);
	});

	it("the sync option does nothing unless asked and refuses contradictory flags", () => {
		const { dir, file } = project();
		expect(applyUsageHookOption(dir, {})).toBeNull();
		expect(existsSync(file)).toBe(false);
		expect(() => applyUsageHookOption(dir, { install: true, remove: true })).toThrow(
			/not both/,
		);
	});

	it("`letra sync` without the option neither installs nor removes it", async () => {
		const root = createBenchFixture();
		dirs.push(root);
		const settingsFile = join(root, ".claude", "settings.json");
		await syncNow(root);
		expect(existsSync(settingsFile)).toBe(false);

		const { dir, file } = project(userSettings);
		applyUsageHook(dir, "install");
		const before = readFileSync(file, "utf8");
		await syncNow(dir);
		expect(readFileSync(file, "utf8")).toBe(before);
	});
});
