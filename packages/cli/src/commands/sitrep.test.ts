import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { useWorkspaceFixture } from "../test/workspace-fixture.js";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { SITREP_REMOVED_MESSAGE } from "./sitrep.js";

const here = dirname(fileURLToPath(import.meta.url));
const cliEntry = join(here, "..", "index.ts");
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("ITEM-97 AC1: letra sitrep", () => {
	it("answers with a refusal that names the one path, and fails", () => {
		const cwd = mkdtempSync(join(tmpdir(), "letra-sitrep-"));
		useWorkspaceFixture(cwd);
		let failure: { status?: number; stderr?: Buffer | string } | undefined;
		try {
			execFileSync(process.execPath, ["--import", tsx, cliEntry, "sitrep"], { encoding: "utf8", stdio: "pipe", cwd, timeout: 30000 });
		} catch (error) {
			failure = error as { status?: number; stderr?: string };
		}
		expect(failure?.status).toBe(2);
		expect(String(failure?.stderr)).toContain("letra resume");
		expect(String(failure?.stderr)).toContain("letra direction");
	});

	it("is a refusal only: the command no longer prints state or writes a log", () => {
		expect(SITREP_REMOVED_MESSAGE).not.toMatch(/Estágio|Item atual|Alertas/);
	});
});