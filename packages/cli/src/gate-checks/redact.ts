/** ITEM-172: what a command printed, safe to store on the item and to show (LESSONS L10). */
import { homedir, tmpdir } from "node:os";
import { redactMachinePaths } from "../storage/state-migration.js";

export const OUTPUT_TAIL_LIMIT = 2000;
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|KEY/i;
/** Shorter values ("1", "on") are switches, and hiding them would hide the output. */
const MIN_SECRET_LENGTH = 4;
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences start with ESC
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

function replaceAllInsensitive(text: string, needle: string, name: string): string {
	return text.replace(
		new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
		() => name,
	);
}

/** `C:\Users\x` as it also appears: `C:/Users/x`, `/c/Users/x`, `/mnt/c/Users/x`, JSON-escaped. */
function spellings(path: string): string[] {
	const slashed = path.replaceAll("\\", "/");
	const drive = /^([A-Za-z]):\/(.*)$/.exec(slashed);
	return [
		path,
		slashed,
		JSON.stringify(path).slice(1, -1),
		...(drive ? [`/mnt/${drive[1]}/${drive[2]}`, `/${drive[1]}/${drive[2]}`] : []),
	];
}

/** The path of the checkout without the person's folder. */
export function displayPath(path: string): string {
	return redactHome(path);
}

/**
 * The `workspace` of an answer (ITEM-96) with the person's folder shown as `~`. The
 * id still says which workspace it is.
 */
export function withoutPersonalPath<T extends { path: string | null }>(context: T): T {
	return context.path === null ? context : { ...context, path: displayPath(context.path) };
}

function redactHome(text: string): string {
	let redacted = text;
	for (const [path, name] of [
		[tmpdir(), "<tmp>"],
		[homedir(), "~"],
	] as const) {
		if (!path || path === "/" || path.length < 4) continue;
		for (const spelling of spellings(path)) {
			redacted =
				process.platform === "win32"
					? replaceAllInsensitive(redacted, spelling, name)
					: redacted.split(spelling).join(name);
		}
	}
	return redacted;
}

export function redactOutput(
	text: string,
	root: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	let redacted = text.replace(ANSI, "");
	const secrets = Object.entries(env)
		.filter(
			([name, value]) =>
				SECRET_NAME.test(name) && value && value.trim().length >= MIN_SECRET_LENGTH,
		)
		.map(([, value]) => value!.trim())
		.sort((a, b) => b.length - a.length);
	for (const secret of new Set(secrets)) redacted = redacted.split(secret).join("<oculto>");
	redacted = redactMachinePaths(redacted, root);
	return redactHome(redacted);
}

export function outputTail(text: string, root: string, env?: NodeJS.ProcessEnv): string {
	const clean = redactOutput(text, root, env).trimEnd();
	return clean.length > OUTPUT_TAIL_LIMIT ? clean.slice(-OUTPUT_TAIL_LIMIT) : clean;
}
