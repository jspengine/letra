/**
 * ITEM-106 (spec skill-letra-onboard-v0): the `letra-onboard` skill, one body
 * for every tool. It walks an agent, in Claude Code, Cursor or VS Code Copilot,
 * from a freshly initialised project to the first item with a valid direction.
 *
 * The skill only conducts: the person decides, and publishing the workflow is
 * the one step it never performs. It uses nothing but Letra's own CLI and MCP,
 * so it does not depend on a feature of any one tool. Installing it is
 * ITEM-107's job; this module only renders it.
 */

export const ONBOARD_SKILL_NAME = "letra-onboard";

export const ONBOARD_SKILL_DESCRIPTION =
	"Conduz o onboarding do Letra num projeto novo: preenche o contexto do projeto com o humano, propõe o fluxo de trabalho, prepara a publicação e cria o primeiro item. Use quando o usuário pedir para configurar o Letra, o primeiro fluxo ou o contexto do projeto.";

/** The body, shared by the `SKILL.md` of Claude Code and Copilot and by the Cursor command. */
const BODY = `# Onboarding do Letra

Você conduz; o humano decide. Pergunte uma coisa de cada vez e escreva só o que o humano confirmou.
Nunca invente fatos do projeto e nunca publique o fluxo: publicar é só do humano.

## Fase 1. Ler o estado

1. \`letra direction --json\` mostra o que o Letra espera agora. Siga o \`nextCommand\` quando houver.
2. \`letra doctor --json\` traz \`resolution.workspaceDir\` (a pasta dos arquivos de contexto) e avisos.
3. \`GOVERNANCE_NOT_FILLED\` lista os arquivos de contexto ainda vazios: é o que a fase 2 preenche.
4. \`letra flow workflow list\` diz se o workspace já tem um fluxo publicado.

## Fase 2. Preencher o contexto do projeto

Entreviste o humano e escreva, na pasta \`workspaceDir\`, uma linha de conteúdo por resposta (os comentários dos arquivos trazem as perguntas):

- \`context.md\`: para que o projeto existe, quem usa, o domínio, o que fica de fora.
- \`constitution.md\`: as regras que o agente nunca pode quebrar (arquitetura, código, segurança).
- \`glossary.md\`: os termos do projeto, um por linha.
- \`constraints.md\`: limites técnicos, de prazo ou de negócio.

Leia o projeto (README, manifestos, pastas) para propor respostas e peça confirmação. Ao terminar, rode \`letra doctor\` de novo: o aviso deve sumir.

## Fase 3. Propor o fluxo

Descreva ao humano, em texto, os estágios (por exemplo backlog, design, code, review, done), quem atua em cada um e onde há aprovação humana. Pergunte o que ele muda. Não crie nada ainda.

## Fase 4. Preparar o rascunho do fluxo

- Sem fluxo publicado: o modelo do workspace é a versão 1; vá para a fase 5 com \`publish-initial\`.
- Com fluxo publicado: \`letra flow workflow template <id> --template flow-main --name "<nome>"\` cria o rascunho e \`letra flow workflow validate <id>\` o confere.
- Ajustes finos de estágios e papéis o humano faz no quadro: \`letra flow serve\`.

## Fase 5. Entregar a publicação ao humano

1. \`letra flow workflow publish-initial --preview\` (ou \`letra flow workflow publish <id> --preview\`) mostra estágios, gates, o hash e a razão que serão assinados. Qualquer ator pode rodar.
2. Mostre essa saída ao humano e entregue os dois comandos, sem a opção de prévia: "rode no seu terminal, fora do agente".
3. Se a publicação for recusada (\`AGENT_RUNTIME\`, \`NO_INTERACTIVE_TERMINAL\`, \`NOT_CONFIRMED\`), não tente de novo: espere o humano publicar.
4. Quando ele disser que publicou, confirme com \`letra flow workflow list\`.

## Fase 6. Primeiro item

1. \`letra flow backlog add "<o primeiro trabalho, em uma frase>"\`.
2. O humano ativa o item no quadro (\`letra flow serve\`); a direção então indica o claim do estágio.
3. \`letra direction --json\` confirma que o item tem direção válida e o próximo comando.

## Regras

- O estado do trabalho é a direção, nunca um arquivo: não leia nem edite os arquivos de estado do Letra.
- Toda operação que muda estado leva a revisão que a direção devolveu.
- Se uma operação for recusada com \`humanRequired: true\`, pare e peça ao humano.
- Se travar, rode \`letra resume\` e retome da fase em que parou.
`;

/** The shared body. */
export function onboardSkillBody(): string {
	return BODY;
}

/** `SKILL.md` for Claude Code (`.claude/skills`) and VS Code Copilot (`.github/skills`): frontmatter, then the body. */
export function renderOnboardSkillMd(): string {
	return `---\nname: ${ONBOARD_SKILL_NAME}\ndescription: ${ONBOARD_SKILL_DESCRIPTION}\n---\n\n${BODY}`;
}

/** The Cursor command (`.cursor/commands/letra-onboard.md`): a plain Markdown prompt, with no frontmatter. */
export function renderOnboardCursorCommand(): string {
	return BODY;
}

/** Every `letra ...` command the body names inside backticks, without placeholders' quotes. */
export function letraCommandsIn(text: string): string[] {
	const commands: string[] = [];
	for (const match of text.matchAll(/`(letra [^`]+)`/g)) {
		const raw = match[1] ?? "";
		// "(ou ...)" alternatives and trailing prose are not part of a command.
		commands.push(raw.trim());
	}
	return [...new Set(commands)];
}
