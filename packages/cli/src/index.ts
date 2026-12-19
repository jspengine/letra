import workspaceCommand from "./commands/workspace.js";
import "./runtime/enforce-node-version.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { ADAPTER_REGISTRY } from "./adapters/registry.js";
import { installWorkspaceBusyHandler } from "./workspace-busy.js";
import decisionCommand from "./commands/decision.js";
import flowCommand from "./commands/flow.js";
import focus from "./commands/focus.js";
import healthCommand from "./commands/health.js";
import logCommand from "./commands/log.js";
import usageCommand from "./commands/usage.js";
import pulseCommand from "./commands/pulse.js";
import sitrepCommand from "./commands/sitrep.js";
import syncCommand from "./commands/sync.js";
import acCommand from "./commands/ac.js";
import backupsCommand from "./commands/backups.js";
import { exportCommand, inspectCommand } from "./commands/inspect.js";
import activityContextCommand from "./commands/activity-context.js";
import directionCommand from "./commands/direction.js";
import resumeCommand from "./commands/resume.js";
import folderCommand from "./commands/folder.js";
import openCommand from "./commands/open.js";
import { ambiguityMessage, findAmbiguity } from "./workspace/entry.js";
import { WorkspaceRequiredError, requireWorkspace } from "./workspace/required.js";
import hookCommand from "./commands/hook.js";
import mcpCommand from "./commands/mcp.js";
import operationCommand from "./commands/operation.js";
import workCommand from "./commands/work.js";
import prCommand from "./commands/pr.js";
import { init } from "./commands/init.js";
import { lint } from "./commands/lint.js";
import { specCatalog, specNew } from "./commands/spec.js";
import { LEGACY_REDIRECTS, redirectLegacyCommand } from "./commands/legacy-redirect.js";
import { validate } from "./commands/validate.js";
import { diagnose } from "./commands/diagnose.js";
import { status } from "./commands/status.js";
import { checkDs } from "./commands/check-ds.js";
import doctorCommand from "./commands/doctor.js";
import specLintCommand from "./commands/spec-lint.js";
import specMigrateFrontmatterCommand from "./commands/spec-migrate-frontmatter.js";
import securityCommand from "./commands/security.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const pkg = JSON.parse(readFileSync(join(resolve(__dirname, ".."), "package.json"), "utf-8"));

const program = new Command();

program
	.name("letra")
	.description("SDD-agnostic memory framework for AI coding agents")
	.version(pkg.version);

program
	.command("init [path]")
	.option("--yes", "Skip prompts and use defaults")
	.option("--serve", "Open web UI after init (starts flow serve)")
	.option(
		"--workspace <name>",
		"Workspace name in ~/.letra/workspaces (default: the project folder name)",
	)
	.option("--no-tui", "Disable TUI wizard, use text prompts")
	.option(
		"--tool <ids>",
		`AI tools to set up, comma-separated (${Object.keys(ADAPTER_REGISTRY).join(", ")}). Default: the agent running the command, then the tools already in the project, then none`,
	)
	.option("--no-adapters", "Do not generate instruction files for any AI tool")
	.option("--type <type>", "Project type: web-app, cli, library or mobile (default: web-app)")
	.description(
		"Initialize Letra: data in ~/.letra/workspaces/<name>; the project folder is registered in its workspace.json",
	)
	.action((path, options) =>
		// commander turns --no-tui into `tui: false`; init reads `noTui: false` as "text prompts".
		init(path, {
			yes: options.yes,
			serve: options.serve,
			workspace: options.workspace,
			tool: options.tool,
			type: options.type,
			// commander turns --no-adapters into `adapters: false` (and `true` by default).
			adapters: options.adapters,
			noTui: options.tui === false ? false : undefined,
		}),
	);

program
	.command("setup [path]")
	.option("--port <number>", "Port for the web UI", "3000")
	.description("Open web UI setup wizard to configure a workspace")
	.action(async (path, options) => {
		const port = Number.parseInt(options.port, 10) || 3000;
		const { execSync } = await import("node:child_process");
		const { createConnection } = await import("node:net");
		const checkPort = (p: number) =>
			new Promise<boolean>((resolve) => {
				const client = createConnection(p, "127.0.0.1", () => {
					client.end();
					resolve(true);
				});
				client.on("error", () => resolve(false));
			});
		const isRunning = await checkPort(port);
		const cmd =
			process.platform === "win32"
				? "start"
				: process.platform === "darwin"
					? "open"
					: "xdg-open";
		const setupUrl = `http://localhost:${port}/?setup=true`;
		if (isRunning) {
			try {
				execSync(`${cmd} "${setupUrl}"`, { stdio: "ignore" });
			} catch {}
			console.log(`\n  Web UI already running → ${setupUrl}\n`);
		} else {
			console.log(`\n  Starting web UI on port ${port}...\n`);
			const root = resolve(process.cwd(), path ?? ".");
			const { FlowServer } = await import("./commands/flow-serve.js");
			const server = new FlowServer(root, port);
			try {
				await server.start();
				console.log(`\n  Setup Wizard → ${setupUrl}\n`);
				if (options.open !== false) {
					try {
						execSync(`${cmd} "${setupUrl}"`, { stdio: "ignore" });
					} catch {}
				}
				await new Promise<void>((resolve) => {
					process.on("SIGINT", () => {
						server.stop();
						resolve();
					});
				});
			} catch (err) {
				console.error(`Failed to start server on port ${port}:`, (err as Error).message);
				process.exit(1);
			}
		}
	});

program
	.command("status")
	.description("Show workspace status or list workspaces")
	.action(() => status());

const specCmd = program.command("spec").description("Manage specs");

specCmd
	.command("new <name>")
	.option("--template <type>", "Template type: web-api, cli-tool, mobile-feature")
	.description("Create a new spec from template")
	.action((name, options) => specNew(name, { ...options }));

// ITEM-11 AC1: linking writes through `operation link-item-spec` now.
specCmd
	.command("link")
	.description(`[redirecionado] use: ${LEGACY_REDIRECTS.specLink.nextCommand}`)
	.allowUnknownOption()
	.allowExcessArguments()
	.action(() => redirectLegacyCommand(LEGACY_REDIRECTS.specLink));

specCmd
	.command("catalog [path]")
	.option("--json", "Exibir a matriz completa em JSON")
	.description("Gerar a matriz canônica de specs e itens")
	.action((path, options) => specCatalog(path, options));

program.command("lint [path]").description("Validate spec format and completeness").action(lint);

program
	.command("check:ds [path]")
	.description("Validate client conformance with Letra Design System")
	.action(checkDs);

program
	.command("validate [path]")
	.option("--watch", "Watch specs and re-validate on change")
	.option("--format <type>", "Output format: text, github-annotation, junit")
	.option("--json", "Output results as JSON (equivalent to --format json)")
	.description("Check if artifacts meet acceptance criteria")
	.action(async (path, options) => {
		if (options.json) options.format = "json";
		await validate(path, { ...options });
	});

program
	.command("diagnose [path]")
	.description("Detect and fix drifts between specs, code, and workflow")
	.action((path) => diagnose(path));

program.addCommand(acCommand());
program.addCommand(activityContextCommand());
program.addCommand(directionCommand());
program.addCommand(hookCommand());
program.addCommand(resumeCommand());
program.addCommand(folderCommand());
program.addCommand(workspaceCommand());
program.addCommand(openCommand());
program.addCommand(mcpCommand());
program.addCommand(operationCommand());
program.addCommand(workCommand());
program.addCommand(prCommand());
program.addCommand(decisionCommand());
program
	.command("push [path]")
	.option("--dry-run", "Show what would be pushed without writing")
	.description("Sync workspace artifacts to target repository")
	.action((path, options) => import("./commands/push.js").then((m) => m.push(path, options)));

program.addCommand(flowCommand());
program.addCommand(focus());
program.addCommand(healthCommand());
program.addCommand(backupsCommand());
program.addCommand(inspectCommand());
program.addCommand(exportCommand());
program.addCommand(logCommand());
program.addCommand(usageCommand());
program.addCommand(pulseCommand());
program.addCommand(sitrepCommand());
program.addCommand(syncCommand());
program.addCommand(doctorCommand());
program.addCommand(specLintCommand());
program.addCommand(specMigrateFrontmatterCommand());
program.addCommand(securityCommand());

installWorkspaceBusyHandler();
// ITEM-137/138: a folder in several workspaces, or in none, has no workspace of its own. Stops before the command writes anything.
// `mcp` waits for select_workspace (ITEM-137), `hook` must never break an agent session.
const WORKSPACE_FREE_COMMANDS = new Set(["init", "open", "list", "folder", "help", "mcp", "hook"]);
program.hook("preAction", (_program, actionCommand) => {
	let top = actionCommand;
	while (top.parent && top.parent !== program) top = top.parent;
	if (WORKSPACE_FREE_COMMANDS.has(top.name())) return;
	const found = findAmbiguity();
	if (found) {
		console.error(ambiguityMessage(found));
		process.exit(1);
	}
	try {
		requireWorkspace();
	} catch (error) {
		if (!(error instanceof WorkspaceRequiredError)) throw error;
		console.error(error.message);
		process.exit(1);
	}
});

program.parse();
