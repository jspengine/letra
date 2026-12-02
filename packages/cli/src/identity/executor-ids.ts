/**
 * ITEM-105 (spec executor-neutro): the executor of each AI tool. One table, so
 * the tool chosen at `letra init`, the client name an MCP client sends and the
 * executor registry of the harness all speak the same ids.
 */

/** Tool id (`--tool`) to executor id of the harness registry. */
const EXECUTOR_OF_TOOL: Readonly<Record<string, string>> = {
	"claude-code": "claude-code",
	cursor: "cursor",
	vscode: "vscode-copilot",
	opencode: "opencode",
	codex: "codex",
};

/** The executor a tool runs as, or undefined for a tool that has none in the registry. */
export function executorForTool(tool: string): string | undefined {
	return EXECUTOR_OF_TOOL[tool];
}

/** The executor of the first chosen tool that has one: the workspace's preferred executor. */
export function preferredExecutorForTools(tools: readonly string[]): string | undefined {
	for (const tool of tools) {
		const executor = executorForTool(tool);
		if (executor) return executor;
	}
	return undefined;
}

/**
 * The executor id an MCP client name stands for, when it is a known one. VS Code
 * reports itself as "Visual Studio Code" (or `vscode`), and Copilot runs inside it.
 */
export function executorForClientName(clientName: string | undefined): string | undefined {
	const name = clientName?.trim().toLowerCase();
	if (!name) return undefined;
	if (name === "vscode" || name.startsWith("visual studio code") || name.includes("copilot")) return "vscode-copilot";
	return EXECUTOR_OF_TOOL[name];
}

/** The executor ids the harness registry knows, for the "unknown executor" notice. */
export const KNOWN_EXECUTOR_IDS: readonly string[] = [...new Set(Object.values(EXECUTOR_OF_TOOL))];
