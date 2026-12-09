/**
 * Projeção do servidor MCP do Letra nos arquivos JSON de configuração de MCP
 * dos editores. Os formatos divergem só na chave raiz e no campo `type`:
 *   - Claude Code e Copilot harness (`.mcp.json`): { "mcpServers": { letra: { command, args } } }
 *     (o Copilot declara `type: "stdio"`: `mcpServersStdio`)
 *   - Cursor (`.cursor/mcp.json`) e Kiro
 *     (`.kiro/settings/mcp.json`):            { "mcpServers": { letra: { command, args } } }
 *   - VS Code, formato legado (`.vscode/mcp.json`, `servers`): só lido para ser limpo (ITEM-128).
 *
 * JSON não tem comentários para delimitar uma seção gerenciada (como o
 * `.codex/config.toml`), então a posse é inferida pela forma da entrada:
 * `letra` só é atualizada quando aponta para `letra mcp serve`. Outros
 * servidores e campos extras do usuário (env, autoApprove, disabled) são
 * preservados.
 */

export type McpJsonDialect = "servers" | "mcpServers" | "mcpServersStdio";

/** The root key of a dialect. */
const rootKey = (dialect: McpJsonDialect): "servers" | "mcpServers" => (dialect === "servers" ? "servers" : "mcpServers");

const LETRA_COMMAND = "letra";
const LETRA_ARGS = ["mcp", "serve", "--stdio"] as const;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** With a workspace id the server starts bound to it (ITEM-137): `--workspace <id>`. */
export function letraMcpEntry(dialect: McpJsonDialect, workspaceId?: string | null): JsonObject {
	const base = { command: LETRA_COMMAND, args: [...LETRA_ARGS, ...(workspaceId ? ["--workspace", workspaceId] : [])] };
	return dialect === "mcpServers" ? base : { type: "stdio", ...base };
}

function isLetraManaged(entry: JsonObject): boolean {
	const args = Array.isArray(entry.args) ? entry.args : [];
	return entry.command === LETRA_COMMAND && args[0] === "mcp" && args[1] === "serve";
}

export function mergeMcpJsonConfig(content: string, dialect: McpJsonDialect, path: string, workspaceId?: string | null): string {
	let doc: unknown = {};
	if (content.trim().length > 0) {
		try {
			doc = JSON.parse(content);
		} catch {
			throw new Error(`"${path}" is not plain JSON (comments are not supported); Letra will not rewrite it.`);
		}
	}
	if (!isObject(doc)) throw new Error(`"${path}" must contain a JSON object.`);

	const key = rootKey(dialect);
	const servers = doc[key] ?? {};
	if (!isObject(servers)) throw new Error(`"${path}" has a "${key}" field that is not an object.`);

	const existing = servers.letra;
	if (existing !== undefined && (!isObject(existing) || !isLetraManaged(existing))) {
		throw new Error(`The existing "letra" server in "${path}" is not managed by Letra and will not be overwritten.`);
	}

	const next = { ...doc, [key]: { ...servers, letra: { ...(existing ?? {}), ...letraMcpEntry(dialect, workspaceId) } } };
	return `${JSON.stringify(next, null, 2)}\n`;
}

/**
 * ITEM-128: `.vscode/mcp.json` (the `servers` format) is what the Copilot harness no
 * longer reads. Takes Letra's own entry out of it; what the person put there stays,
 * and a file left with nothing is deleted.
 */
export function retireLegacyVscodeMcp(content: string): { action: "keep" } | { action: "rewrite"; content: string } | { action: "delete" } {
	let doc: unknown;
	try {
		doc = JSON.parse(content);
	} catch {
		return { action: "keep" };
	}
	if (!isObject(doc) || !isObject(doc.servers)) return { action: "keep" };
	const letra = doc.servers.letra;
	if (!isObject(letra) || !isLetraManaged(letra)) return { action: "keep" };
	const { letra: _letra, ...others } = doc.servers;
	const { servers: _servers, ...rest } = doc;
	const inputs = Array.isArray(rest.inputs) ? rest.inputs : [];
	const restKeys = Object.keys(rest).filter((name) => name !== "inputs");
	if (Object.keys(others).length === 0 && inputs.length === 0 && restKeys.length === 0) return { action: "delete" };
	const next = Object.keys(others).length > 0 ? { ...rest, servers: others } : rest;
	return { action: "rewrite", content: `${JSON.stringify(next, null, 2)}
` };
}
