/** ITEM-172: what a command printed, safe to store on the item and to show (LESSONS L10). */
import { homedir, tmpdir } from "node:os";
import { redactMachinePaths } from "../storage/state-migration.js";

export const OUTPUT_TAIL_LIMIT = 2000;
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|KEY/i;
/** Values shorter than this are hidden last, so that they never break a path into pieces. */
const SHORT_SECRET = 4;
const HIDDEN = "<oculto>";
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

/** Hides every occurrence, overlapping ones included. */
function hide(text: string, secrets: string[]): string {
	const spans: Array<[number, number]> = [];
	for (const secret of secrets)
		for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1))
			spans.push([at, at + secret.length]);
	spans.sort((a, b) => a[0] - b[0]);
	let shown = "";
	let end = 0;
	for (const [from, to] of spans) {
		if (from >= end) shown += text.slice(end, from) + HIDDEN;
		end = Math.max(end, to);
	}
	return shown + text.slice(end);
}

/** How much of the start of a cut text is the end of one of `values`. */
function cutPiece(text: string, values: string[]): number {
	const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
	const start = fold(text.slice(0, Math.max(0, ...values.map((value) => value.length))));
	let longest = 0;
	for (const value of values.map(fold))
		for (let from = 1; from < value.length && value.length - from > longest; from++)
			if (start.startsWith(value.slice(from))) longest = value.length - from;
	return longest;
}

/** `cut` says the text starts in the middle of the output, maybe inside a secret or a path. */
export function redactOutput(
	text: string,
	root: string,
	env: NodeJS.ProcessEnv = process.env,
	cut = false,
): string {
	const secrets = [
		...new Set(
			Object.entries(env)
				.filter(([name]) => SECRET_NAME.test(name))
				.map(([, value]) => value?.trim() ?? "")
				.filter((value) => value !== ""),
		),
	];
	let redacted = text.replace(ANSI, "");
	if (cut) {
		const paths = [tmpdir(), homedir(), root].flatMap(spellings);
		const piece = cutPiece(redacted, [...secrets, ...paths]);
		if (piece > 0) redacted = HIDDEN + redacted.slice(piece);
	}
	const long = secrets.filter((secret) => secret.length >= SHORT_SECRET);
	const short = secrets.filter((secret) => secret.length < SHORT_SECRET);
	redacted = redactHome(redactMachinePaths(hide(redacted, long), root));
	if (short.length === 0) return redacted;
	// What was already put in place of something is not output.
	return redacted
		.split(/(<oculto>|<tmp>)/)
		.map((part, index) => (index % 2 === 0 ? hide(part, short) : part))
		.join("");
}

export function outputTail(
	text: string,
	root: string,
	env?: NodeJS.ProcessEnv,
	cut = false,
): string {
	const clean = redactOutput(text, root, env, cut).trimEnd();
	return clean.length > OUTPUT_TAIL_LIMIT ? clean.slice(-OUTPUT_TAIL_LIMIT) : clean;
}
