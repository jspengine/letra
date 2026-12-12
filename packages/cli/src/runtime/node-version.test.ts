/**
 * ITEM-141 AC5: the Node minimum (22.13) is checked at startup, before the
 * first `node:sqlite` import, and the CLI stops with a clear message instead
 * of leaking ERR_UNKNOWN_BUILTIN_MODULE.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
	checkNodeVersion,
	MINIMUM_NODE_MESSAGE,
	MINIMUM_NODE_VERSION,
	supportedNodeVersion,
} from "./node-version.js";

describe("supportedNodeVersion (ITEM-141 AC5)", () => {
	it.each([
		["22.12.0", false],
		["22.0.0", false],
		["20.19.0", false],
		["22.13.0", true],
		["22.13.1", true],
		["22.22.0", true],
		["23.0.0", true],
		["24.14.0", true],
		["v22.12.9", false],
		["v22.13.0", true],
	])("%s -> %s", (version, expected) => {
		expect(supportedNodeVersion(version)).toBe(expected);
	});

	it("treats a version it cannot read as unsupported", () => {
		expect(supportedNodeVersion("")).toBe(false);
		expect(supportedNodeVersion("not-a-version")).toBe(false);
	});

	it("declares 22.13 as the minimum", () => {
		expect(MINIMUM_NODE_VERSION).toBe("22.13.0");
	});
});

describe("checkNodeVersion (ITEM-141 AC5)", () => {
	it("passes silently on a supported version", () => {
		expect(checkNodeVersion("22.13.0")).toEqual({ ok: true });
	});

	it("refuses an old Node with the message that names the way out", () => {
		const result = checkNodeVersion("22.12.0");
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.message).toContain("atualize o Node para 22.13 ou superior");
		expect(result.message).toContain("22.12.0");
		expect(result.message).not.toContain("ERR_UNKNOWN_BUILTIN_MODULE");
		expect(MINIMUM_NODE_MESSAGE).toContain("atualize o Node para 22.13 ou superior");
	});
});

describe("startup with an old Node (ITEM-141 AC5)", () => {
	const dir = mkdtempSync(join(tmpdir(), "letra-node-version-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	// Real process, real entry point: a preload makes `process.versions.node` read 22.12.0.
	const preload = join(dir, "fake-node-version.mjs");
	writeFileSync(
		preload,
		"Object.defineProperty(process.versions, 'node', { value: process.env.FAKE_NODE_VERSION });\n",
	);
	const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const entry = resolve(fileURLToPath(new URL("../index.ts", import.meta.url)));

	function startWith(version: string) {
		return spawnSync(
			process.execPath,
			["--import", tsx, "--import", pathToFileURL(preload).href, entry, "--version"],
			{
				cwd: dir,
				encoding: "utf8",
				env: {
					...process.env,
					FAKE_NODE_VERSION: version,
					HOME: dir,
					USERPROFILE: dir,
				},
				timeout: 60_000,
			},
		);
	}

	it("stops with code 1, the message, and no ERR_UNKNOWN_BUILTIN_MODULE on 22.12", () => {
		const run = startWith("22.12.0");
		expect(run.status).toBe(1);
		expect(run.stderr).toContain("atualize o Node para 22.13 ou superior");
		expect(`${run.stdout}${run.stderr}`).not.toContain("ERR_UNKNOWN_BUILTIN_MODULE");
		expect(run.stdout).toBe("");
	}, 70_000);

	it("starts normally on 22.13", () => {
		const run = startWith("22.13.0");
		expect(run.status).toBe(0);
		expect(run.stdout).toMatch(/\d+\.\d+\.\d+/);
	}, 70_000);
});

describe("engines (ITEM-141 AC5)", () => {
	const read = (path: string) =>
		JSON.parse(
			readFileSync(resolve(fileURLToPath(new URL(path, import.meta.url))), "utf8"),
		) as {
			engines?: { node?: string };
		};

	it("the package and the workspace root both require Node >=22.13", () => {
		expect(read("../../package.json").engines?.node).toBe(">=22.13");
		expect(read("../../../../package.json").engines?.node).toBe(">=22.13");
	});
});
