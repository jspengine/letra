/**
 * The audit trail of the file adapter: one JSONL file per day under
 * `session-log/`, plus the legacy `session-log.json` still read for older
 * workspaces. Only the file adapter and the session-log maintenance calls
 * (save, prune) reach this module.
 */
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LogEntry, SessionLog } from "../../session-log.js";
import { getLetraDir } from "../../workspace/resolver.js";

const LOG_FILE = "session-log.json";
const LOG_DIR = "session-log";
const WRITE_ATTEMPTS = 5;
const MAX_ENTRIES = 2000;
const RETRYABLE_WRITE_CODES = new Set(["UNKNOWN", "EBUSY", "EPERM", "EACCES"]);

let temporaryFileCounter = 0;
const ensuredDirectories = new Set<string>();
const appendFileDescriptors = new Map<string, number>();

export function logPath(root: string): string {
	return join(getLetraDir(root), LOG_FILE);
}

function logDir(root: string): string {
	return join(getLetraDir(root), LOG_DIR);
}

export function jsonlPathForDate(root: string, date = new Date()): string {
	const iso = date.toISOString();
	const year = iso.slice(0, 4);
	const month = iso.slice(5, 7);
	const day = iso.slice(8, 10);
	return join(logDir(root), year, month, `${day}.jsonl`);
}

export function normalizeLogEntry(entry: Partial<LogEntry>): LogEntry | null {
	if (
		typeof entry.id !== "string" ||
		typeof entry.timestamp !== "string" ||
		typeof entry.action !== "string" ||
		typeof entry.description !== "string"
	) {
		return null;
	}
	return {
		id: entry.id,
		timestamp: entry.timestamp,
		action: entry.action,
		description: entry.description,
		itemId: typeof entry.itemId === "string" ? entry.itemId : null,
		acId: typeof entry.acId === "string" ? entry.acId : null,
		details:
			typeof entry.details === "object" &&
			entry.details !== null &&
			!Array.isArray(entry.details)
				? entry.details
				: {},
		level: entry.level === "debug" ? "debug" : "info",
	};
}

export function readLegacyEntries(root: string): LogEntry[] {
	const file = logPath(root);
	if (!existsSync(file)) return [];
	try {
		const raw = readFileSync(file, "utf-8");
		const log = JSON.parse(raw) as Partial<SessionLog>;
		if (!Array.isArray(log.entries)) return [];
		return log.entries
			.map((entry) => normalizeLogEntry(entry as Partial<LogEntry>))
			.filter((entry): entry is LogEntry => entry !== null);
	} catch {
		return [];
	}
}

function listJsonlFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...listJsonlFiles(fullPath));
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			files.push(fullPath);
		}
	}
	return files;
}

export function readJsonlEntries(root: string): LogEntry[] {
	const entries: LogEntry[] = [];
	for (const file of listJsonlFiles(logDir(root))) {
		let raw = "";
		try {
			raw = readFileSync(file, "utf-8");
		} catch {
			continue;
		}
		for (const line of raw.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const entry = normalizeLogEntry(JSON.parse(line) as Partial<LogEntry>);
				if (entry) entries.push(entry);
			} catch {}
		}
	}
	return entries;
}

function ensureDirectory(dir: string): void {
	if (ensuredDirectories.has(dir)) return;
	mkdirSync(dir, { recursive: true });
	ensuredDirectories.add(dir);
}

export function appendJsonlLine(file: string, line: string): void {
	const dir = dirname(file);
	ensureDirectory(dir);
	let fd = appendFileDescriptors.get(file);
	if (fd === undefined) {
		fd = openSync(file, "a");
		appendFileDescriptors.set(file, fd);
	}
	writeSync(fd, `${line}\n`);
}

function closeAppendDescriptor(file: string): void {
	const fd = appendFileDescriptors.get(file);
	if (fd === undefined) return;
	closeSync(fd);
	appendFileDescriptors.delete(file);
}

/** Fecha todos os descritores de arquivo de append abertos pelo session-log. */
export function closeSessionLogHandles(): void {
	for (const [, fd] of appendFileDescriptors) closeSync(fd);
	appendFileDescriptors.clear();
}

export interface SessionLogWriteOptions {
	replaceFile?: (source: string, destination: string) => void;
	sleep?: (milliseconds: number) => void;
}

function sleepSync(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isRetryableWriteError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		RETRYABLE_WRITE_CODES.has(error.code)
	);
}

function replaceWithRetry(
	source: string,
	destination: string,
	options: SessionLogWriteOptions,
): void {
	const replaceFile = options.replaceFile ?? renameSync;
	const sleep = options.sleep ?? sleepSync;
	for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
		try {
			replaceFile(source, destination);
			return;
		} catch (error) {
			if (!isRetryableWriteError(error) || attempt === WRITE_ATTEMPTS) throw error;
			sleep(20 * 2 ** (attempt - 1));
		}
	}
}

export function saveSessionLog(
	root: string,
	log: SessionLog,
	options: SessionLogWriteOptions = {},
): void {
	const dir = getLetraDir(root);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	if (log.entries.length > MAX_ENTRIES) {
		log.entries = log.entries.slice(-MAX_ENTRIES);
	}
	const destination = logPath(root);
	const temporaryFile = join(dir, `.${LOG_FILE}.${process.pid}.${++temporaryFileCounter}.tmp`);
	try {
		writeFileSync(temporaryFile, JSON.stringify(log, null, 2), "utf-8");
		replaceWithRetry(temporaryFile, destination, options);
	} finally {
		if (existsSync(temporaryFile)) rmSync(temporaryFile, { force: true });
	}
}

export function pruneSessionLog(root: string, keepDays: number, now = new Date()): string[] {
	if (!Number.isFinite(keepDays) || keepDays < 1) {
		throw new Error("--keep must be a positive number of days");
	}
	const cutoff = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate() - keepDays + 1,
	);
	const removed: string[] = [];
	for (const file of listJsonlFiles(logDir(root))) {
		const match = file.match(/session-log[\\/](\d{4})[\\/](\d{2})[\\/](\d{2})\.jsonl$/);
		if (!match) continue;
		const fileDay = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
		if (fileDay < cutoff) {
			closeAppendDescriptor(file);
			rmSync(file, { force: true });
			removed.push(file);
		}
	}
	return removed;
}
