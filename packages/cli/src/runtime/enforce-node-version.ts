/**
 * ITEM-141 AC5: imported first by the entry point. On a Node older than 22.13
 * it prints the reason and exits with code 1 before any other module (and so
 * before `node:sqlite`) is loaded.
 */
import { writeSync } from "node:fs";
import { checkNodeVersion } from "./node-version.js";

const check = checkNodeVersion(process.versions.node);
if (!check.ok) {
	// writeSync: process.exit would cut a pending async write on a pipe.
	try {
		writeSync(2, `${check.message}\n`);
	} catch {
		/* stderr closed: the exit code still says it */
	}
	process.exit(1);
}
