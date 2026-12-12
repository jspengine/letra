/**
 * ITEM-141 AC5: the Node minimum of the CLI.
 *
 * `node:sqlite` shipped without a flag in Node 22.13. On 22.12 or older the
 * first `require("node:sqlite")` fails with `ERR_UNKNOWN_BUILTIN_MODULE`, which
 * tells the user nothing. The check runs before anything else is imported
 * (see `runtime/enforce-node-version.ts`) and names the way out instead.
 */
export const MINIMUM_NODE_VERSION = "22.13.0";

export const MINIMUM_NODE_MESSAGE = "atualize o Node para 22.13 ou superior";

export type NodeVersionCheck = { ok: true } | { ok: false; message: string };

function parse(version: string): [number, number, number] | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `version` is at least 22.13.0. A version that cannot be read is not supported. */
export function supportedNodeVersion(version: string): boolean {
	const found = parse(version);
	const minimum = parse(MINIMUM_NODE_VERSION) as [number, number, number];
	if (!found) return false;
	for (let index = 0; index < 3; index++) {
		const a = found[index] as number;
		const b = minimum[index] as number;
		if (a !== b) return a > b;
	}
	return true;
}

export function checkNodeVersion(version: string): NodeVersionCheck {
	if (supportedNodeVersion(version)) return { ok: true };
	return {
		ok: false,
		message: `letra: este Node e o ${version || "desconhecido"}; ${MINIMUM_NODE_MESSAGE}.`,
	};
}
