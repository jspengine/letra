/**
 * ITEM-139 (130.4, D6): the single write gate.
 *
 * Every file the Letra writes, moves, copies or removes goes through a gate built here.
 * A gate knows its roots (the workspace directory and the folders of its
 * `workspace.json`) and refuses any destination whose real path, after `..`, relative
 * paths and links are resolved, is not inside one of them. The write itself happens on
 * that real path, so what was checked is what is written.
 *
 * This module and the operational state store (130.5) are the only places allowed to
 * call the writing functions of `node:fs`; `architecture/write-gate.test.ts` enforces it.
 */
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";

export const WRITE_OUTSIDE_WORKSPACE = "WRITE_OUTSIDE_WORKSPACE";

/** The gate refused a destination: names what was asked, where it really lands and what is allowed. */
export class WriteOutsideWorkspaceError extends Error {
	readonly code = WRITE_OUTSIDE_WORKSPACE;

	constructor(
		readonly requestedPath: string,
		readonly realPath: string,
		readonly allowedRoots: string[],
	) {
		super(
			[
				`${WRITE_OUTSIDE_WORKSPACE}: gravação recusada fora do workspace.`,
				`  caminho pedido: ${requestedPath}`,
				`  caminho real:   ${realPath}`,
				`  raízes permitidas: ${allowedRoots.length > 0 ? allowedRoots.join(", ") : "(nenhuma)"}`,
				"Grave dentro do workspace ou registre a pasta com `letra folder add <caminho>`.",
			].join("\n"),
		);
		this.name = "WriteOutsideWorkspaceError";
	}
}

/** A file replacement that could not be verified: the old file is intact and no temporary is left. */
export class WriteVerificationError extends Error {
	constructor(readonly path: string) {
		super(
			`O conteúdo gravado em ${path} não confere com o pedido; o arquivo anterior foi mantido.`,
		);
		this.name = "WriteVerificationError";
	}
}

type FileData = string | Uint8Array;

export interface WriteFileOptions {
	encoding?: BufferEncoding;
	mode?: number;
	/** `wx` fails when the file already exists (exclusive create). */
	flag?: "w" | "wx" | "a";
}

/**
 * The `node:fs` functions the gate uses. Tests inject a failing one to prove that a
 * failure at any step leaves the old file intact (AC3); production uses `node:fs`.
 */
export interface GateFileSystem {
	writeFileSync: typeof fs.writeFileSync;
	appendFileSync: typeof fs.appendFileSync;
	readFileSync: typeof fs.readFileSync;
	renameSync: typeof fs.renameSync;
	rmSync: typeof fs.rmSync;
	rmdirSync: typeof fs.rmdirSync;
	mkdirSync: typeof fs.mkdirSync;
	copyFileSync: typeof fs.copyFileSync;
}

const nodeFileSystem: GateFileSystem = {
	writeFileSync: fs.writeFileSync,
	appendFileSync: fs.appendFileSync,
	readFileSync: fs.readFileSync,
	renameSync: fs.renameSync,
	rmSync: fs.rmSync,
	rmdirSync: fs.rmdirSync,
	mkdirSync: fs.mkdirSync,
	copyFileSync: fs.copyFileSync,
};

export interface WriteGate {
	/** The real paths of the roots, in the order they were given. */
	readonly roots: readonly string[];
	/** The real destination of `path`, or a WriteOutsideWorkspaceError. Writes nothing. */
	check(path: string): string;
	/** Writes a file, creating the missing parent folders. */
	writeFile(path: string, data: FileData, options?: WriteFileOptions | BufferEncoding): string;
	/**
	 * Replaces a file verifiably: writes a temporary beside it, reads it back and
	 * compares, and only then renames it over the old one. Any failure removes the
	 * temporary and leaves the old file as it was.
	 */
	replaceFile(
		path: string,
		data: FileData,
		options?: { encoding?: BufferEncoding; mode?: number },
	): string;
	appendFile(path: string, data: FileData, encoding?: BufferEncoding): string;
	mkdir(path: string): string;
	/**
	 * Creates one new folder, private to this user (0700), failing with EEXIST when
	 * anything is already there, a link included. Its parent must exist.
	 */
	mkdirExclusive(path: string): string;
	/** Removes a file or (with `recursive`) a folder; a missing path is not an error. */
	remove(path: string, options?: { recursive?: boolean }): void;
	/** Removes a folder only when it is empty; throws otherwise. */
	removeEmptyDir(path: string): void;
	/** Both ends must be inside the roots: the source disappears from where it was. */
	rename(from: string, to: string): string;
	/** Only the destination is checked: the source is read, not changed. */
	copyFile(from: string, to: string): string;
	/** Copies a folder tree; only the destination is checked. */
	copyDir(from: string, to: string): string;
}

function samePath(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isInside(root: string, candidate: string): boolean {
	const [r, c] =
		process.platform === "win32"
			? [root.toLowerCase(), candidate.toLowerCase()]
			: [root, candidate];
	if (r === c) return true;
	const rel = relative(r, c);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function segments(absolute: string): { root: string; parts: string[] } {
	const { root } = parse(absolute);
	return {
		root,
		parts: absolute
			.slice(root.length)
			.split(/[\\/]+/)
			.filter(Boolean),
	};
}

const MAX_LINK_HOPS = 40;

/**
 * The real destination of `path`: absolute, `..` resolved, and every link along the
 * way followed, including a link whose target does not exist yet. The part of the
 * path that does not exist is appended as it is.
 */
export function realDestination(path: string): string {
	const absolute = resolve(path);
	// Fast path: the whole path exists, so the system resolves every link in one call.
	try {
		return fs.realpathSync.native(absolute);
	} catch {
		// Missing, or a link whose target is missing: decided below.
	}
	let exists = true;
	try {
		fs.lstatSync(absolute);
	} catch {
		exists = false;
	}
	const parent = dirname(absolute);
	if (!exists && parent !== absolute)
		return join(realDestination(parent), segments(absolute).parts.at(-1) ?? "");
	return walkDestination(absolute);
}

/** The slow walk: one component at a time, following each link, including a dangling one. */
function walkDestination(path: string): string {
	let { root: current, parts } = segments(path);
	let hops = 0;
	while (parts.length > 0) {
		const part = parts.shift() as string;
		const next = join(current, part);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(next);
		} catch {
			// From here on nothing exists: the rest is appended as it is.
			return join(canonical(current), part, ...parts);
		}
		if (stat.isSymbolicLink()) {
			hops += 1;
			if (hops > MAX_LINK_HOPS) throw new Error(`Links demais ao resolver ${path}`);
			const target = segments(resolve(current, fs.readlinkSync(next)));
			current = target.root;
			parts = [...target.parts, ...parts];
			continue;
		}
		current = next;
	}
	// Canonical spelling (case, short names) of a path that holds no link any more.
	return canonical(current);
}

function canonical(path: string): string {
	try {
		return fs.realpathSync.native(path);
	} catch {
		return path;
	}
}

function letraHome(): string {
	return realDestination(join(homedir(), ".letra"));
}

function workspacesHome(): string {
	return realDestination(join(homedir(), ".letra", "workspaces"));
}

export interface CreateWriteGateOptions {
	/** Absolute folders the gate may write in. Relative roots are refused. */
	roots: string[];
	/** Injected file system, for failure tests. Defaults to `node:fs`. */
	fileSystem?: GateFileSystem;
}

export function createWriteGate(options: CreateWriteGateOptions): WriteGate {
	const io = options.fileSystem ?? nodeFileSystem;
	const roots: string[] = [];
	for (const root of options.roots) {
		if (!isAbsolute(root))
			throw new Error(`Raiz do portão de gravação precisa ser absoluta: ${root}`);
		const real = realDestination(root);
		if (!roots.some((known) => samePath(known, real))) roots.push(real);
	}

	// Resolved once per gate: the home does not move while a command runs.
	const home = { letra: letraHome(), workspaces: workspacesHome() };

	function check(path: string): string {
		return assertAllowed(path, realDestination(path));
	}

	function assertAllowed(path: string, real: string): string {
		const containing = roots.filter((root) => isInside(root, real));
		// Nothing in ~/.letra outside `workspaces/<x>`, even when a registered folder holds ~/.letra.
		const inLetraHome = isInside(home.letra, real);
		const allowed = inLetraHome
			? containing.some(
					(root) => isInside(home.workspaces, root) && !samePath(home.workspaces, root),
				)
			: containing.length > 0;
		if (!allowed) throw new WriteOutsideWorkspaceError(path, real, [...roots]);
		return real;
	}

	function ensureParent(real: string): void {
		io.mkdirSync(dirname(real), { recursive: true });
	}

	function writeFile(
		path: string,
		data: FileData,
		options?: WriteFileOptions | BufferEncoding,
	): string {
		const real = check(path);
		ensureParent(real);
		io.writeFileSync(real, data, typeof options === "string" ? options : options);
		return real;
	}

	function replaceFile(
		path: string,
		data: FileData,
		options: { encoding?: BufferEncoding; mode?: number } = {},
	): string {
		const real = check(path);
		ensureParent(real);
		const temporary = `${real}.letra-tmp-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
		const expected =
			typeof data === "string"
				? Buffer.from(data, options.encoding ?? "utf8")
				: Buffer.from(data);
		try {
			io.writeFileSync(temporary, expected, {
				flag: "wx",
				...(options.mode !== undefined ? { mode: options.mode } : {}),
			});
			const written = io.readFileSync(temporary);
			if (!Buffer.from(written).equals(expected)) throw new WriteVerificationError(real);
			io.renameSync(temporary, real);
		} catch (error) {
			try {
				fs.rmSync(temporary, { force: true });
			} catch {
				// Keep the original error; the temporary is best-effort cleanup.
			}
			throw error;
		}
		return real;
	}

	function appendFile(path: string, data: FileData, encoding?: BufferEncoding): string {
		const real = check(path);
		ensureParent(real);
		io.appendFileSync(real, data, encoding);
		return real;
	}

	function mkdir(path: string): string {
		const real = check(path);
		io.mkdirSync(real, { recursive: true });
		return real;
	}

	function mkdirExclusive(path: string): string {
		const real = check(path);
		io.mkdirSync(real, { mode: 0o700 });
		return real;
	}

	function remove(path: string, options: { recursive?: boolean } = {}): void {
		const absolute = resolve(path);
		let isLink = false;
		try {
			isLink = fs.lstatSync(absolute).isSymbolicLink();
		} catch {
			check(absolute);
			return;
		}
		// A link goes itself, not what it points to: what counts is where the link lives.
		const target = isLink
			? assertAllowed(
					path,
					join(realDestination(dirname(absolute)), segments(absolute).parts.at(-1) ?? ""),
				)
			: check(absolute);
		io.rmSync(target, { force: true, recursive: options.recursive === true });
	}

	function removeEmptyDir(path: string): void {
		io.rmdirSync(check(path));
	}

	function rename(from: string, to: string): string {
		const source = check(from);
		const destination = check(to);
		ensureParent(destination);
		io.renameSync(source, destination);
		return destination;
	}

	function copyFile(from: string, to: string): string {
		const destination = check(to);
		ensureParent(destination);
		io.copyFileSync(from, destination);
		return destination;
	}

	function copyDir(from: string, to: string): string {
		const destination = check(to);
		io.mkdirSync(destination, { recursive: true });
		for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
			const source = join(from, entry.name);
			const target = join(destination, entry.name);
			if (entry.isDirectory()) copyDir(source, target);
			else copyFile(source, target);
		}
		return destination;
	}

	return {
		roots,
		check,
		writeFile,
		replaceFile,
		appendFile,
		mkdir,
		mkdirExclusive,
		remove,
		removeEmptyDir,
		rename,
		copyFile,
		copyDir,
	};
}
