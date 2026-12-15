import { Command } from "commander";
import chalk from "chalk";
import { resolve } from "node:path";
import { resolveCliActor } from "../identity/agent-runtime.js";
import { backlogActionAdd, backlogActionList, type BacklogListOptions } from "./flow-backlog.js";
import { flowBoardAction } from "./flow-board.js";
import { flowDiffAction } from "./flow-edit-diff.js";
import { flowExportAction } from "./flow-export-import.js";
import { backlogImportGitHubAction, backlogImportLinearAction } from "./flow-import-issues.js";
import { flowInitAction } from "./flow-init.js";
import { flowMoveAction } from "./flow-move.js";
import { handoffAction } from "./flow-handoff.js";
import { flowServeAction } from "./flow-serve.js";
import { flowVisualizeAction } from "./flow-visualize.js";
import { flowPhasesAction } from "./flow-phases.js";
import { LEGACY_REDIRECTS, redirectLegacyCommand } from "./legacy-redirect.js";
import {
	workflowDraftCommand,
	workflowDraftRevisionsCommand,
	workflowTemplateCommand,
	workflowAdaptersCommand,
	workflowLocationsCommand,
	workflowListCommands,
	workflowPublishCommand,
	workflowPublishPreviewCommand,
	workflowRollbackCommand,
	workflowShowCommand,
	workflowUpdateDraftCommand,
	workflowValidateCommand,
	workflowVersionsCommand,
} from "./flow-workflow.js";

export default function flowCommand() {
	const cmd = new Command("flow");

	cmd.command("init [path]")
		.option("--quick", "Quick setup with 3 questions only")
		.option("--template <name>", "Template to use (default: flow-main)")
		.description("Initialize workflow in .letra/workflow.json")
		.action((path: string | undefined, options: { quick?: boolean; template?: string }) => {
			flowInitAction(path, { quick: options.quick, template: options.template });
		});

	cmd.command("start")
		.option("--template <name>", "Template to use (default: flow-main)")
		.description("Quick start workflow with SDLC default template")
		.action((options: { template?: string }) => {
			flowInitAction(undefined, { quick: true, template: options.template || "flow-main" });
		});

	const backlog = cmd.command("backlog").description("Manage backlog items");

	backlog
		.command("add <description>")
		.option("--spec <name>", "Spec name to link")
		.option(
			"--id <item-id>",
			"Use a specific ITEM-N identifier instead of the next sequential ID",
		)
		.description("Add item to the first stage")
		.action(async (description: string, options: { spec?: string; id?: string }) => {
			await backlogActionAdd(undefined, description, options.spec, options.id);
		});

	backlog
		.command("list")
		.description("List all items with stage and age")
		.option("--wide", "Show complete descriptions on one line")
		.option("--json", "Output items as JSON")
		.option("--stage <id>", "Filter by stage ID")
		.option("--open", "Exclude final stages and archived items")
		.action((options: BacklogListOptions) => {
			backlogActionList(undefined, options);
		});

	const importCmd = backlog.command("import").description("Import issues from external sources");

	importCmd
		.command("github <repo>")
		.option("--label <label>", "Filter by label")
		.option("--limit <number>", "Max issues to import", "50")
		.description("Import open issues from a GitHub repository")
		.action((repo: string, options: { label?: string; limit?: string }) => {
			backlogImportGitHubAction(undefined, repo, options);
		});

	importCmd
		.command("linear <team>")
		.option("--limit <number>", "Max issues to import", "50")
		.description("Import issues from a Linear team")
		.action((team: string, options: { limit?: string }) => {
			backlogImportLinearAction(undefined, team, options);
		});

	cmd.command("move <item-id>")
		.option("--to <stage>", "Target stage id or name")
		.option("--auto", "Automatically discover next stage by order")
		.option("--force", "Deprecated; does not bypass workflow passage rules")
		.option("--actor <actor>", "Auditable human identity required with --force")
		.option("--reason <reason>", "Auditable reason required with --force")
		.option("--run <run-id>", "Select the active Run for this item")
		.description("Move item to another stage and regenerate adapters")
		.action(
			(
				itemId: string,
				options: {
					to?: string;
					auto?: boolean;
					force?: boolean;
					actor?: string;
					reason?: string;
					run?: string;
				},
			) => {
				if (!options.to && !options.auto) {
					console.log(chalk.red("Either --to or --auto is required"));
					process.exit(1);
				}
				return flowMoveAction(undefined, itemId, options);
			},
		);

	cmd.command("board")
		.description("Show board with all stages and items")
		.action(() => {
			flowBoardAction(undefined);
		});

	cmd.command("export")
		.option("--minified", "Output JSON without indentation")
		.description("Export workflow to stdout")
		.action((options: { minified?: boolean }) => {
			flowExportAction(undefined, options);
		});

	// ITEM-11 AC1: legacy commands that wrote the workflow directly. They keep
	// their names for one release and only point to the domain operation.
	const legacy = (
		name: string,
		redirect: (typeof LEGACY_REDIRECTS)[keyof typeof LEGACY_REDIRECTS],
	) =>
		cmd
			.command(name)
			.description(`[redirecionado] use: ${redirect.nextCommand}`)
			.allowUnknownOption()
			.allowExcessArguments()
			.action(() => redirectLegacyCommand(redirect));

	legacy("import", LEGACY_REDIRECTS.import);

	cmd.command("serve")
		.option("--port <number>", "Port to listen on", "3000")
		.option("--open", "Open browser automatically")
		.option(
			"--autopilot",
			"Enable deterministic semiautonomous dispatcher (human gates still block)",
		)
		.description("Start local web server with live board")
		.action((options: { port?: string; open?: boolean; autopilot?: boolean }) => {
			flowServeAction(undefined, {
				port: options.port ? Number(options.port) : undefined,
				open: options.open,
				autopilot: options.autopilot,
			});
		});

	cmd.command("visualize")
		.option("--output <file>", "Save diagram to file")
		.description("Generate Mermaid diagram of workflow")
		.action((options: { output?: string }) => {
			flowVisualizeAction(undefined, options);
		});

	legacy("claim", LEGACY_REDIRECTS.claim);
	legacy("release", LEGACY_REDIRECTS.release);

	cmd.command("handoff <item-id>")
		.option("--to <agent>", "Target agent role (e.g., reviewer, security)")
		.option("--summary <text>", "Handoff summary")
		.option("--evidence <items...>", "Evidence files or descriptions")
		.option("--executor <id>", "Executor ID performing the handoff")
		.option("--rollback", "Rollback the last handoff")
		.description("Handoff item to another agent or rollback")
		.action(
			async (
				itemId: string,
				options: {
					to?: string;
					summary?: string;
					evidence?: string[];
					executor?: string;
					rollback?: boolean;
				},
			) => {
				await handoffAction(undefined, itemId, options);
			},
		);

	legacy("ac", LEGACY_REDIRECTS.ac);
	legacy("edit", LEGACY_REDIRECTS.edit);
	legacy("bind", LEGACY_REDIRECTS.bind);

	cmd.command("diff [v1] [v2]")
		.description("Show diff between workflow versions")
		.action((...args: unknown[]) => {
			const strings = args.filter((a): a is string => typeof a === "string");
			flowDiffAction(undefined, strings[0], strings[1]);
		});

	cmd.command("phases <item-id>")
		.description("Show current phase for an item")
		.action((itemId: string) => {
			flowPhasesAction(itemId);
		});

	legacy("phase-transition", LEGACY_REDIRECTS.phaseTransition);
	legacy("autopilot", LEGACY_REDIRECTS.autopilot);
	legacy("phase-run", LEGACY_REDIRECTS.phaseRun);

	const workflow = cmd.command("workflow").description("Manage versioned workflow definitions");

	workflow
		.command("list")
		.description("List all workflow definitions")
		.action(() => {
			workflowListCommands(resolve(process.cwd()));
		});

	workflow
		.command("show <id>")
		.description("Show workflow definition details")
		.action((id: string) => {
			workflowShowCommand(resolve(process.cwd()), id);
		});

	workflow
		.command("draft <id>")
		.option("--actor <actor>", "Identity actor", undefined)
		.option("--based-on <version>", "Base version number", undefined)
		.description("Create a draft for editing")
		.action((id: string, options: { actor: string; basedOn?: string }) => {
			const actor = resolveCliActor(resolve(process.cwd()), options.actor);
			workflowDraftCommand(
				resolve(process.cwd()),
				id,
				actor,
				options.basedOn ? Number(options.basedOn) : undefined,
			);
		});

	workflow
		.command("validate <id>")
		.description("Validate current draft")
		.action((id: string) => {
			workflowValidateCommand(resolve(process.cwd()), id);
		});

	workflow
		.command("publish <id>")
		.option("--actor <actor>", "Identity actor", undefined)
		.option("--revision <revision>", "Expected revision number")
		.option("--reason <reason>", "Publication reason")
		.option("--preview", "Show what would be signed, without writing or signing (any actor)")
		.description("Publish current draft as new version")
		.action(
			async (
				id: string,
				options: { actor: string; revision?: string; reason?: string; preview?: boolean },
			) => {
				const root = resolve(process.cwd());
				if (options.preview) {
					workflowPublishPreviewCommand(
						root,
						id,
						options.reason,
						options.revision ? Number(options.revision) : undefined,
					);
					return;
				}
				if (!options.revision || !options.reason) {
					console.log(
						chalk.red(
							"Erro: --revision e --reason são obrigatórios (use --preview para ver o que será assinado).",
						),
					);
					process.exitCode = 1;
					return;
				}
				const actor = resolveCliActor(root, options.actor);
				await workflowPublishCommand(
					root,
					id,
					actor,
					Number(options.revision),
					options.reason,
				);
			},
		);

	workflow
		.command("publish-initial")
		.option("--actor <actor>", "Identity actor", undefined)
		.option("--preview", "Show what would be signed, without writing or signing (any actor)")
		.description(
			"Publish version 1 of the workspace template when no workflow is versioned yet (ITEM-35)",
		)
		.action(async (options: { actor?: string; preview?: boolean }) => {
			const root = resolve(process.cwd());
			const {
				prepareInitialWorkflowVersion,
				publishInitialWorkflowVersion,
				PUBLISH_INITIAL_VERSION_COMMAND,
			} = await import("../workflow-versions/bootstrap.js");
			const { signWithHumanPresence } = await import("../identity/presence.js");
			const { printPublicationPreview, publicationRefusal, reportPublicationRefusal } =
				await import("../workflow-versions/publication-guidance.js");
			try {
				const prepared = prepareInitialWorkflowVersion(root);
				if (options.preview) {
					if (prepared.status !== "ready") {
						console.log(chalk.yellow(`Nada a publicar (${prepared.reason}).`));
						return;
					}
					printPublicationPreview({
						content: prepared.content,
						contentHash: prepared.details.contentHash,
						reason: prepared.reason,
						publishCommand: PUBLISH_INITIAL_VERSION_COMMAND,
					});
					return;
				}
				const actor = resolveCliActor(root, options.actor);
				// Publishing is signed (ITEM-69 AC11): the person confirms at the terminal.
				if (prepared.status === "ready" && !actor.startsWith("human:")) {
					reportPublicationRefusal(
						publicationRefusal(
							"AGENT_RUNTIME",
							PUBLISH_INITIAL_VERSION_COMMAND,
							`${PUBLISH_INITIAL_VERSION_COMMAND} --preview`,
						),
					);
					return;
				}
				let proof: Awaited<ReturnType<typeof signWithHumanPresence>>["proof"];
				if (prepared.status === "ready") {
					const signed = await signWithHumanPresence(
						root,
						actor,
						"workflow.publish",
						prepared.details,
						{
							summary: "Publicar a versão 1 do workflow a partir do template.",
							expected: "publicar",
						},
					);
					if (!signed.proof) {
						reportPublicationRefusal(
							publicationRefusal(
								signed.refusal ?? "NO_INTERACTIVE_TERMINAL",
								PUBLISH_INITIAL_VERSION_COMMAND,
								`${PUBLISH_INITIAL_VERSION_COMMAND} --preview`,
							),
						);
						return;
					}
					proof = signed.proof;
				}
				const result = publishInitialWorkflowVersion(root, actor, proof);
				if (result.status === "published") {
					console.log(
						chalk.green(
							`✓ Versão ${result.version.number} publicada a partir do template (${result.version.workflowId})`,
						),
					);
					return;
				}
				const reasons = {
					"already-versioned": "o workspace já tem workflow versionado; nada a fazer",
					"no-template": "o workflow do workspace não declara template",
					"template-unavailable":
						"o template não pôde ser carregado do harness; rode letra doctor",
				} as const;
				console.log(chalk.yellow(`Nada publicado: ${reasons[result.reason]}.`));
				if (result.reason !== "already-versioned") process.exitCode = 1;
			} catch (error) {
				console.log(
					chalk.red(`Erro: ${error instanceof Error ? error.message : String(error)}`),
				);
				process.exitCode = 1;
			}
		});

	workflow
		.command("rollback <id>")
		.option("--actor <actor>", "Identity actor", undefined)
		.requiredOption("--version <version>", "Version number to restore")
		.requiredOption("--reason <reason>", "Rollback reason")
		.description("Rollback to a previous version (publishes new derived version)")
		.action(async (id: string, options: { actor: string; version: string; reason: string }) => {
			const actor = resolveCliActor(resolve(process.cwd()), options.actor);
			await workflowRollbackCommand(
				resolve(process.cwd()),
				id,
				actor,
				Number(options.version),
				options.reason,
			);
		});

	workflow
		.command("versions <id>")
		.description("List all published versions")
		.action((id: string) => {
			workflowVersionsCommand(resolve(process.cwd()), id);
		});

	workflow
		.command("history <id>")
		.description("List draft revision history")
		.action((id: string) => {
			workflowDraftRevisionsCommand(resolve(process.cwd()), id);
		});

	workflow
		.command("template <id>")
		.option("--template <name>", "Template name")
		.option("--name <name>", "Workflow name")
		.option("--actor <actor>", "Identity actor", undefined)
		.description("Create workflow from template")
		.action((id: string, options: { template?: string; name?: string; actor: string }) => {
			const actor = resolveCliActor(resolve(process.cwd()), options.actor);
			workflowTemplateCommand(
				resolve(process.cwd()),
				id,
				actor,
				options.template ?? "",
				options,
			);
		});

	workflow
		.command("adapters <id>")
		.option("--tools <tools>", "Comma-separated tools")
		.option("--list", "List active adapters")
		.option("--actor <actor>", "Identity actor", undefined)
		.description("Manage workflow adapters")
		.action((id: string, options: { tools?: string; list?: boolean; actor: string }) => {
			const actor = resolveCliActor(resolve(process.cwd()), options.actor);
			workflowAdaptersCommand(resolve(process.cwd()), id, {
				tools: options.tools,
				list: options.list,
			});
		});

	workflow
		.command("locations <id>")
		.option("--add <path>", "Add location")
		.option("--remove <id>", "Remove location")
		.option("--list", "List locations")
		.option("--actor <actor>", "Identity actor", undefined)
		.description("Manage workflow locations")
		.action(
			(
				id: string,
				options: { add?: string; remove?: string; list?: boolean; actor: string },
			) => {
				const actor = resolveCliActor(resolve(process.cwd()), options.actor);
				workflowLocationsCommand(resolve(process.cwd()), id, {
					add: options.add,
					remove: options.remove,
					list: options.list,
				});
			},
		);

	return cmd;
}
