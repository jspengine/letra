import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import ora from "ora";
import { flowServeAction } from "./flow-serve.js";
import { generateAdapters } from "../adapters/generate.js";
import { supportedAdapterTools } from "../adapters/registry.js";
import { detectLanguage } from "../adapters/language-registry.js";
import { writeWorkflow } from "./flow-init.js";
import type { Workflow } from "./flow-init.js";
import {
	ensureDefaultHarness,
	getWorkspacePath,
	initWorkspace,
	slugifyWorkspaceName,
} from "../workspace/index.js";
import { LETRA_FOLDER, LINK_FILE, clearWorkspaceCache, getLetraDir } from "./../workspace/resolver.js";
import { resolveCliActor } from "../identity/agent-runtime.js";
import { PUBLISH_INITIAL_VERSION_COMMAND, prepareInitialWorkflowVersion, publishInitialWorkflowVersion } from "../workflow-versions/bootstrap.js";
import { signWithHumanPresence } from "../identity/presence.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

/**
 * ITEM-35: publishes version 1 of the template for a new workspace and
 * returns a line for the init summary. Publishing is signed (ITEM-69 AC11):
 * the person confirms at the terminal; inside an agent, a pipe or a script no
 * proof is issued, nothing is published and the line points to the command.
 * A failure never breaks the init.
 */
export async function publishInitialVersionForInit(workspaceDir: string): Promise<string | null> {
	try {
		const actor = resolveCliActor(workspaceDir);
		const prepared = prepareInitialWorkflowVersion(workspaceDir);
		if (prepared.status === "skipped") return null;
		const proof = actor.startsWith("human:")
			? (await signWithHumanPresence(workspaceDir, actor, "workflow.publish", prepared.details, { summary: "Publicar a versão 1 do workflow a partir do template.", expected: "publicar" })).proof
			: undefined;
		const result = publishInitialWorkflowVersion(workspaceDir, actor, proof);
		return result.status === "published"
			? `  ${chalk.gray("Workflow:")}  versão ${result.version.number} publicada a partir do template`
			: null;
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error);
		return chalk.yellow(`  Workflow sem versão publicada (${cause}); agentes não terão Run até um humano rodar: ${PUBLISH_INITIAL_VERSION_COMMAND}`);
	}
}

function ask(query: string, options: string[]): Promise<string> {
	if (!process.stdin.isTTY) return Promise.resolve(options[0]);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return new Promise((resolve) => {
		const formatted = `${chalk.cyan(query)} ${options.map((o) => chalk.gray(`(${o})`)).join(" ")}\n> `;
		rl.question(formatted, (answer) => {
			rl.close();
			const trimmed = answer.trim().toLowerCase();
			if (trimmed && options.some((o) => o.toLowerCase().startsWith(trimmed))) {
				resolve(options.find((o) => o.toLowerCase().startsWith(trimmed)) ?? options[0]);
			} else if (trimmed && options.includes(trimmed)) {
				resolve(trimmed);
			} else {
				resolve(options[0]);
			}
		});
	});
}

function adaptConfig(projectType: string): string {
	const config: Record<
		string,
		{
			severity: string;
			minChars?: number;
			maxDays?: number;
			blacklist?: string[];
		}
	> = {
		"conteudo-minimo": { severity: "warning", minChars: 50 },
		"consistencia-terminologia": { severity: "warning" },
		"detecao-tom": {
			severity: "warning",
			blacklist: ["tipo", "tá", "pra", "blz", "kkk", "eita", "oi", "oi pessoal"],
		},
		"drift-temporal": { severity: "warning", maxDays: 30 },
		"secoes-vazias": { severity: "warning" },
		"acs-sem-metrica": { severity: "warning" },
		"baixa-confianca": { severity: "warning" },
	};

	if (projectType === "library") {
		config["detecao-tom"] = { severity: "off" };
		config["drift-temporal"] = { severity: "warning", maxDays: 60 };
	} else if (projectType === "mobile") {
		config["drift-temporal"] = { severity: "error", maxDays: 14 };
		config["baixa-confianca"] = { severity: "error" };
	} else if (projectType === "cli") {
		config["detecao-tom"] = { severity: "off" };
	}
	return JSON.stringify({ heuristics: config }, null, 2);
}

const adapterTools = supportedAdapterTools();
const TOOL_MAP: Record<string, string[]> = Object.fromEntries([
	...adapterTools.flatMap(
		(adapter) =>
			[
				[adapter.id, [adapter.id]],
				[adapter.label.toLowerCase(), [adapter.id]],
			] as Array<[string, string[]]>,
	),
	["todos", adapterTools.map((adapter) => adapter.id)],
]);

function normalizedPath(path: string): string {
	return path.replace(/\\/g, "/");
}

function stableLocationId(path: string): string {
	const normalized = normalizedPath(path).toLowerCase();
	let hash = 2166136261;
	for (const char of normalized) {
		hash ^= char.charCodeAt(0);
		hash = Math.imul(hash, 16777619);
	}
	const name =
		normalized
			.split("/")
			.filter(Boolean)
			.pop()
			?.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "project";
	return `loc-${name}-${(hash >>> 0).toString(36)}`;
}

function externalWorkspaceWorkflow(
	workspaceName: string,
	projectRoot: string,
	harnessVersion: string,
): Workflow {
	const now = new Date().toISOString();
	const locationPath = normalizedPath(projectRoot);
	return {
		version: "1.0",
		name: workspaceName,
		createdAt: now,
		updatedAt: now,
		stages: [
			{ id: "backlog", name: "Backlog", order: 0, zone: "todo" },
			{ id: "design", name: "Design", order: 1, zone: "doing" },
			{ id: "code", name: "Code", order: 2, zone: "doing" },
			{ id: "review", name: "Review", order: 3, zone: "doing" },
			{ id: "done", name: "Done", order: 4, zone: "done" },
		],
		items: [],
		tools: [],
		template: "flow-main",
		harnessVersion,
		locations: [
			{
				id: stableLocationId(locationPath),
				path: locationPath,
				label: basename(projectRoot) || workspaceName,
				adapters: [],
			},
		],
	};
}

export interface InitOptions {
	yes?: boolean;
	serve?: boolean;
	workspace?: string;
	/** ITEM-12: keep the data in `.letra/` inside the project (the old default). */
	local?: boolean;
	noTui?: boolean;
}

interface InitSetup {
	projectType: string;
	tool: string;
}

/** The wizard both modes run: project type and agent tool (ITEM-12 AC4). */
async function chooseSetup(options: InitOptions): Promise<InitSetup> {
	if (options.yes || !process.stdin.isTTY) return { projectType: "web-app", tool: "todos" };
	if (options.noTui !== false) {
		try {
			const { runInitWizard } = await import("../tui/init-wizard.js");
			const result = await runInitWizard();
			return { projectType: result.projectType, tool: result.tool };
		} catch {
			return { projectType: "web-app", tool: "todos" };
		}
	}
	const projectType = await ask("Project type?", ["web-app", "cli", "library", "mobile"]);
	const toolNames = [...adapterTools.map((adapter) => adapter.label), "Todos"];
	const tool = (await ask("AI coding agent?", toolNames)).toLowerCase();
	return { projectType, tool };
}

/** Governance files and templates, the same in both modes (ITEM-12 AC3). */
function governanceTemplates(lang: string | null): Record<string, string> {
	const stackLine = lang ? `- **Stack**: ${lang}` : "- Sem stack específica (projeto general)";
	const codeRules =
		lang === "Node.js"
			? "- TypeScript estrito (strict: true)\n- Zero dependencies desnecessárias"
			: "- Código limpo e documentado\n- Seguir convenções do ecossistema";
	return {
		"context.md": `# Context

Este arquivo é memória humana curada: intenção, domínio, direção de produto, restrições reais e decisões duráveis.
Estado vivo, item ativo, AC atual, claim, handoff e próxima ação vêm de \`get_direction\` ou \`letra direction --json\`.

## Intent

Por que este projeto existe e qual mudança humana ele quer produzir.

## Product Thesis

Qual aposta de produto guia as decisões.

## Audience

Quem usa este projeto e em quais situações.

## Domain

- ${stackLine}
- Ferramenta: .letra/ memory format
- Público: equipe de desenvolvimento

## Core Concepts

Termos essenciais que um agente precisa entender antes de interpretar specs.

## Product Principles

Princípios duráveis que ajudam a escolher entre soluções tecnicamente válidas.

## Non-Goals

O que explicitamente não faz parte da direção do projeto.

## Important Tradeoffs

Tradeoffs aceitos pelo time.

## Durable Decisions

Decisões humanas que continuam válidas entre sessões.

## Constraints

- Specs devem ser thin (máx 1 página por feature)
- Sem lock-in de IDE
- Drift detection deve funcionar para qualquer domínio (não só código)

## Open Questions

Perguntas humanas ainda abertas.
`,
		"constitution.md": `# Constitution

## Arquitetura
- Adapter layer desde o dia 1 — nunca travar em uma IDE
- Formato .letra/ é a fonte da verdade, não o código
- CLI deve ser extensível via plugins

## Código
${codeRules}

## Specs
- Thin specs: máximo 1 página por feature
- Markdown checklist para acceptance criteria
- Toda spec deve ter: Outcome, Constraints, Exclusions, Acceptance Criteria, Context

## Segurança
- Nunca incluir secrets, tokens ou chaves no repositório
`,
		"glossary.md": `# Glossary

| Termo | Definição |
|-------|-----------|
| **Spec** | Especificação thin que define o que deve ser construído. |
| **Drift** | Divergência entre o que a spec diz e o que o artefato realmente entrega. |
| **Adapter** | Tradutor que converte .letra/ para o formato que uma IDE/agent entende. |
| **Context** | Documento que captura intent, domínio, restrições reais e "porquês" do projeto. |
| **Constitution** | Regras não-negociáveis de arquitetura, código e workflow. |
| **Thin Spec** | Spec de no máximo 1 página, focada em outcome. |
`,
		"lessons-learned.md": `# Lessons Learned

## O que funcionou
- Pesquisar dores reais do SDD antes de definir arquitetura
- Decidir por evidências (métricas, dados) e não por intuição

## O que aprendemos
- Drift detection não pode ser code-centric — público primário são não-devs
- Obsidian nunca deve ser requisito — barreira de adoção
- Specs thin focadas em outcome reduzem atrito

## Padrões a evitar
- Specs gigantes (Markdown Madness)
- Lock-in de IDE
- Spec que vira pseudo-código
`,
		"specs/_template.md": `# Spec Template

> Updated: YYYY-MM-DD

## Outcome
O que o usuário consegue fazer quando isso estiver pronto.

## Constraints
Limitações técnicas e de negócio que não podem ser violadas.

## Exclusions
O que explicitamente NÃO está neste escopo.

## Acceptance Criteria
- [ ] **Critério 1**: Descrição binária (passa/falha).

## Context
Por que estamos construindo isso.
`,
	};
}

/** Writes the governance files, templates and heuristics config into a data dir. */
function writeGovernanceTemplates(dataDir: string, lang: string | null, projectType: string): void {
	mkdirSync(join(dataDir, "decisions"), { recursive: true });
	mkdirSync(join(dataDir, "specs", "_template"), { recursive: true });
	mkdirSync(join(dataDir, "adapters"), { recursive: true });
	for (const [file, content] of Object.entries(governanceTemplates(lang))) {
		writeFileSync(join(dataDir, file), content, "utf-8");
	}
	writeFileSync(join(dataDir, "config.json"), adaptConfig(projectType));
}

/**
 * ITEM-12 AC5: the link holds an absolute path of this machine, so it never
 * belongs in the repository. Appends it once, keeping every existing line and
 * the file's own line ending.
 */
export function ensureGitignoreEntry(projectRoot: string, entry: string): void {
	const path = join(projectRoot, ".gitignore");
	const current = existsSync(path) ? readFileSync(path, "utf-8") : "";
	const lines = current.split(/\r?\n/).map((line) => line.trim());
	if (lines.includes(entry) || lines.includes(`/${entry}`)) return;
	const eol = current.includes("\r\n") ? "\r\n" : "\n";
	const separator = current && !current.endsWith("\n") ? eol : "";
	writeFileSync(path, `${current}${separator}${entry}${eol}`, "utf-8");
}

export async function init(targetPath?: string, options: InitOptions = {}) {
	const root = resolve(process.cwd(), targetPath || ".");

	// ITEM-12 AC7: an initialized project is left as it is. Both markers are
	// checked on the project itself: getLetraDir would follow the link.
	const localDir = join(root, LETRA_FOLDER);
	const linkPath = join(root, LINK_FILE);
	const existing = existsSync(linkPath) ? LINK_FILE : existsSync(localDir) ? `${LETRA_FOLDER}/` : null;
	if (existing) {
		if (options.serve) {
			console.log(chalk.cyan(`${existing} already exists — starting UI...`));
			await flowServeAction(targetPath, { open: true });
			return;
		}
		console.log(chalk.yellow(`Projeto já inicializado: ${existing} existe em ${root}; nada foi alterado.`));
		return;
	}
	if (options.local && options.workspace) {
		console.log(chalk.red("Use --local (dados em .letra/ no projeto) ou --workspace <nome> (dados em ~/.letra), não os dois."));
		process.exitCode = 1;
		return;
	}

	const setup = await chooseSetup(options);
	if (options.local) {
		await initLocal(root, targetPath, setup, options);
		return;
	}
	// ITEM-12 AC1: external by default, named after the project folder.
	await initExternal(root, targetPath, options.workspace ?? basename(root), setup, options);
}

async function initExternal(
	root: string,
	targetPath: string | undefined,
	name: string,
	setup: InitSetup,
	options: InitOptions,
): Promise<void> {
	// ITEM-12 AC6: a name in use is refused before anything is written.
	const workspaceDir = getWorkspacePath(slugifyWorkspaceName(name));
	if (existsSync(workspaceDir)) {
		console.log(chalk.red(`WORKSPACE_EXISTS: já existe um workspace "${slugifyWorkspaceName(name)}" em ${workspaceDir}.`));
		console.log("Próximo passo: letra init --workspace <outro-nome>");
		process.exitCode = 1;
		return;
	}
	const spinner = ora("Creating workspace...").start();
	try {
		mkdirSync(root, { recursive: true });
		const { info } = initWorkspace(name);
		ensureDefaultHarness(info.harnessVersion);
		const lang = detectLanguage(root);
		// ITEM-12 AC3: the same governance files and templates as the local mode.
		writeGovernanceTemplates(workspaceDir, lang, setup.projectType);
		const workflow = externalWorkspaceWorkflow(name, root, info.harnessVersion);
		// ITEM-12 AC4: the wizard's tool decides which adapters are generated.
		workflow.tools = TOOL_MAP[setup.tool] || TOOL_MAP.todos;
		if (lang) workflow.language = lang;
		writeFileSync(join(workspaceDir, "workflow.json"), JSON.stringify(workflow, null, 2), "utf-8");
		writeFileSync(join(root, LINK_FILE), `${workspaceDir}\n`, "utf-8");
		ensureGitignoreEntry(root, LINK_FILE);
		clearWorkspaceCache();
		// ITEM-19 AC3: instruction files already in the project (e.g. from a
		// previous workspace) become the new workspace's bootstrap.
		const { regenerateWorkspaceAdapters } = await import("./sync.js");
		const regenerated = regenerateWorkspaceAdapters(root);
		for (const path of regenerated.conflicts) {
			console.log(chalk.yellow(`  Arquivo de autoria humana preservado: ${path}`));
		}
		// ITEM-35: without a published version no Run is created on claim.
		// The publication asks the person to confirm; keep the spinner off the prompt.
		spinner.stop();
		const initialVersion = await publishInitialVersionForInit(workspaceDir);
		spinner.succeed(chalk.green(`Workspace "${name}" created`));
		if (initialVersion) console.log(initialVersion);
		console.log(`  ${chalk.gray("Data dir:")}  ${workspaceDir}`);
		console.log(`  ${chalk.gray("Project:")}   ${root}`);
		console.log(`  ${chalk.gray("Link:")}      ${join(root, LINK_FILE)} (ignorado pelo Git)`);
		console.log(`  ${chalk.gray("Harness:")}   ${info.harnessVersion}`);
		console.log("");
		console.log("  Next steps:");
		console.log(`    ${chalk.cyan("letra status")}               View workspace info`);
		console.log(`    ${chalk.cyan("letra flow backlog")}         Manage backlog items`);
		console.log(chalk.gray("  Para guardar os dados dentro do projeto, use: letra init --local"));
	} catch (error) {
		spinner.fail(chalk.red("Failed to create workspace"));
		if (error instanceof Error) console.error(chalk.red(`  ${error.message}`));
		process.exitCode = 1;
		return;
	}
	if (options.serve) {
		console.log(`\n${chalk.cyan("Opening web UI...")}\n`);
		await flowServeAction(targetPath, { open: true });
	}
}

/** ITEM-12 AC2: `--local` keeps the previous default, `.letra/` in the project. */
async function initLocal(
	root: string,
	targetPath: string | undefined,
	setup: InitSetup,
	options: InitOptions,
): Promise<void> {
	const letraDir = getLetraDir(root);
	const spinner = ora("Initializing Letra...").start();

	try {
		const lang = detectLanguage(root);
		writeGovernanceTemplates(letraDir, lang, setup.projectType);
		console.log(`    ${chalk.gray("Created")} .letra/config.json`);

		const tools = TOOL_MAP[setup.tool] || TOOL_MAP.todos;
		generateAdapters(root, tools, { source: "init" });

		if ((setup.tool === "todos" || setup.tool === "vscode") && lang === "Node.js") {
			const vscodeDir = join(root, ".vscode");
			if (!existsSync(vscodeDir)) mkdirSync(vscodeDir, { recursive: true });
			const vscodeSettingsPath = join(vscodeDir, "settings.json");
			const vscodeSettingsContent = `{
  "editor.formatOnSave": true,
  "editor.defaultFormatter": "esbenp.prettier-vscode",
  "editor.codeActionsOnSave": {
    "source.fixAll.eslint": "explicit"
  },
  "files.autoSave": "onFocusChange"
}
`;
			writeFileSync(vscodeSettingsPath, vscodeSettingsContent);
			console.log(`    ${chalk.gray("Created")} .vscode/settings.json`);
		}

		spinner.succeed(chalk.green(".letra/ initialized successfully"));
		console.log("");
		console.log("  Next steps:");
		console.log(`    ${chalk.cyan("letra spec new <name>")}  Create your first spec`);
		console.log(`    ${chalk.cyan("letra lint")}             Validate specs`);
		console.log(`    ${chalk.cyan("letra init --serve")}   Open web UI to configure workflow`);

		if (lang) {
			const workflow: Workflow = {
				version: "1.0",
				name: resolve(root).split(/[\\/]/).pop() || "meu-projeto",
				language: lang,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				stages: [
					{ id: "backlog", name: "Backlog", order: 0, zone: "todo" },
					{ id: "design", name: "Design", order: 1, zone: "doing" },
					{ id: "code", name: "Code", order: 2, zone: "doing" },
					{ id: "review", name: "Review", order: 3, zone: "doing" },
					{ id: "done", name: "Done", order: 4, zone: "done" },
				],
				items: [],
				tools,
			};
			writeWorkflow(root, { workflow, source: "init", skipSitrep: true, quiet: true });
		}

		if (options.serve) {
			console.log(`\n${chalk.cyan("Opening web UI...")}\n`);
			await flowServeAction(targetPath, { open: true });
			return;
		}
	} catch (error) {
		spinner.fail(chalk.red("Failed to initialize Letra"));
		process.exit(1);
	}
}
