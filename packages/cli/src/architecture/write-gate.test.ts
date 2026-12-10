import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALLOWED_FS_WRITERS, fsWritesIn } from "../write-gate/allowed-writers.js";

const SRC = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFiles(path);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")
			? [path]
			: [];
	});
}

const relativePath = (path: string) => relative(SRC, path).split(sep).join("/");

describe("one write gate (ITEM-139 AC1)", () => {
	const writers = sourceFiles(SRC)
		.map((path) => ({
			path: relativePath(path),
			writes: fsWritesIn(readFileSync(path, "utf8")),
		}))
		.filter((entry) => entry.writes.length > 0);

	it("writes files with node:fs only in the write gate and the allowed modules", () => {
		const unexpected = writers
			.filter((entry) => !(entry.path in ALLOWED_FS_WRITERS))
			.map((entry) => `${entry.path}: ${entry.writes.join(", ")}`);
		expect(
			unexpected,
			"write through the write gate (src/write-gate), or add the module to ALLOWED_FS_WRITERS with its reason",
		).toEqual([]);
	});

	it("keeps the allow list free of modules that no longer write", () => {
		const paths = writers.map((entry) => entry.path);
		const stale = Object.keys(ALLOWED_FS_WRITERS).filter((path) => !paths.includes(path));
		expect(stale, "remove these from ALLOWED_FS_WRITERS").toEqual([]);
	});
});

describe("the detector of node:fs writes", () => {
	it("finds named imports, namespace calls and require, sync, async and from fs/promises", () => {
		expect(fsWritesIn('import { readFileSync, writeFileSync } from "node:fs";')).toEqual([
			"writeFileSync",
		]);
		expect(fsWritesIn('import {\n\tmkdirSync,\n\trenameSync as move,\n} from "fs";')).toEqual([
			"mkdirSync",
			"renameSync",
		]);
		expect(fsWritesIn('import { rm, appendFile } from "node:fs/promises";')).toEqual([
			"rm",
			"appendFile",
		]);
		expect(fsWritesIn('import * as fs from "node:fs";\nfs.copyFileSync(a, b);')).toEqual([
			"copyFileSync",
		]);
		expect(fsWritesIn('import fsp from "fs/promises";\nawait fsp.writeFile(a, b);')).toEqual([
			"writeFile",
		]);
		expect(fsWritesIn('const { unlinkSync } = require("node:fs");')).toEqual(["unlinkSync"]);
		expect(fsWritesIn('const fs = await import("node:fs");\nfs.rmdirSync(x);')).toEqual([
			"rmdirSync",
		]);
		expect(fsWritesIn('import { promises } from "node:fs";\nawait promises.mkdir(x);')).toEqual(
			["mkdir"],
		);
	});

	it("ignores reads and other modules", () => {
		expect(fsWritesIn('import { existsSync, readFileSync, statSync } from "node:fs";')).toEqual(
			[],
		);
		expect(fsWritesIn('import { writeFile } from "./my-writer.js";')).toEqual([]);
		expect(fsWritesIn('import * as fs from "node:fs";\nfs.readFileSync(a);')).toEqual([]);
	});
});
