import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

/** A folder (often a git repository) that belongs to a workspace. */
export interface WorkspaceFolder {
	name: string;
	/** Absolute path. For a git repository, the repository root. */
	path: string;
	/** `origin` remote URL when the folder is a repository that has one. */
	remote?: string;
}

/** The parts of `workspace.json` that 130.1 owns. Unknown fields are kept as they are. */
export interface WorkspaceFile {
	id: string;
	name: string;
	template?: string;
	folders: WorkspaceFolder[];
	[extra: string]: unknown;
}

/** An invalid `workspace.json`: names the file and the field, never rewrites the file. */
export class WorkspaceFileError extends Error {
	constructor(
		readonly file: string,
		readonly field: string,
		readonly reason: string,
	) {
		super(`workspace.json inválido (${file}), campo "${field}": ${reason}`);
		this.name = "WorkspaceFileError";
	}
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/** Validates already-parsed JSON. `file` is only used in error messages. */
export function validateWorkspaceFile(raw: unknown, file: string): WorkspaceFile {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkspaceFileError(file, "(raiz)", "esperado um objeto JSON");
	}
	const data = raw as Record<string, unknown>;
	if (!nonEmptyString(data.id)) throw new WorkspaceFileError(file, "id", "campo obrigatório ausente");
	if (!nonEmptyString(data.name)) throw new WorkspaceFileError(file, "name", "campo obrigatório ausente");

	// `templateId` is how workspaces were written before 130.1; reading accepts both.
	const templateValue = data.template ?? data.templateId;
	if (templateValue !== undefined && typeof templateValue !== "string") {
		throw new WorkspaceFileError(file, "template", "esperado texto");
	}

	const foldersRaw = data.folders ?? [];
	if (!Array.isArray(foldersRaw)) throw new WorkspaceFileError(file, "folders", "esperado uma lista");
	const seen = new Set<string>();
	const folders = foldersRaw.map((entry, index): WorkspaceFolder => {
		const at = (field: string) => `folders[${index}].${field}`;
		if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
			throw new WorkspaceFileError(file, `folders[${index}]`, "esperado um objeto");
		}
		const folder = entry as Record<string, unknown>;
		if (!nonEmptyString(folder.name)) throw new WorkspaceFileError(file, at("name"), "campo obrigatório ausente");
		if (!nonEmptyString(folder.path)) throw new WorkspaceFileError(file, at("path"), "campo obrigatório ausente");
		if (!isAbsolute(folder.path)) {
			throw new WorkspaceFileError(file, at("path"), `o caminho deve ser absoluto (recebido "${folder.path}")`);
		}
		if (folder.remote !== undefined && typeof folder.remote !== "string") {
			throw new WorkspaceFileError(file, at("remote"), "esperado texto");
		}
		if (seen.has(folder.name)) {
			throw new WorkspaceFileError(file, at("name"), `nome de pasta duplicado "${folder.name}"`);
		}
		seen.add(folder.name);
		return {
			name: folder.name,
			path: folder.path,
			...(folder.remote !== undefined ? { remote: folder.remote } : {}),
		};
	});

	return {
		...data,
		id: data.id,
		name: data.name,
		...(templateValue !== undefined ? { template: templateValue } : {}),
		folders,
	};
}

/** Reads and validates a `workspace.json`. Read-only: it never writes the file. */
export function parseWorkspaceFile(file: string): WorkspaceFile {
	if (!existsSync(file)) throw new WorkspaceFileError(file, "(arquivo)", "arquivo não encontrado");
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(file, "utf-8"));
	} catch (error) {
		throw new WorkspaceFileError(file, "(json)", `JSON inválido: ${(error as Error).message}`);
	}
	return validateWorkspaceFile(raw, file);
}
