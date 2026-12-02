/**
 * ITEM-101: the governance files a new workspace starts with. They are empty
 * skeletons (titles and HTML comments that ask what the person should write),
 * so they say nothing about Letra and nothing false about the project, and
 * they are not a mandatory read until someone writes a real line in them
 * (`hasSubstantiveContent` ignores titles and comments).
 *
 * One generator serves `letra init` (external and local) and the workspace the
 * board creates.
 */
import { join } from "node:path";
import { hasSubstantiveContent } from "./substantive.js";

/** The governance files that describe the project, in the order the doctor lists them. */
export const GOVERNANCE_FILES = [
	"context.md",
	"constitution.md",
	"glossary.md",
	"constraints.md",
] as const;

/** The ones whose absence of content the doctor reports (constraints.md is optional). */
export const GOVERNANCE_FILES_TO_FILL = ["constitution.md", "glossary.md", "context.md"] as const;

export const GOVERNANCE_NOT_FILLED = "GOVERNANCE_NOT_FILLED";

export interface GovernanceNotFilled {
	code: typeof GOVERNANCE_NOT_FILLED;
	message: string;
	files: string[];
	recovery: string;
}

/** Skeleton content for each governance file; `stack` is a detected fact, kept in a comment. */
export function governanceSkeleton(
	stack: string | null = null,
): Record<(typeof GOVERNANCE_FILES)[number], string> {
	const stackNote = stack ? `<!-- Stack detectada: ${stack} -->\n\n` : "";
	return {
		"context.md": `# Context

${stackNote}## Intent
<!-- Por que este projeto existe e qual mudança ele quer produzir? -->

## Audience
<!-- Quem usa o projeto e em quais situações? -->

## Domain
<!-- Quais termos e regras do domínio um agente precisa conhecer antes de ler uma spec? -->

## Non-Goals
<!-- O que fica explicitamente fora da direção do projeto? -->

## Durable Decisions
<!-- Quais decisões humanas continuam válidas entre sessões? -->

## Open Questions
<!-- Quais perguntas ainda estão abertas? -->
`,
		"constitution.md": `# Constitution

## Arquitetura
<!-- Quais regras de arquitetura o agente nunca pode quebrar? -->

## Código
<!-- Quais convenções de código são obrigatórias? -->

## Segurança
<!-- O que nunca pode entrar no repositório ou ser executado? -->
`,
		"glossary.md": `# Glossary

<!-- Um termo por linha: **Termo**: definição curta, no sentido que o projeto usa. -->
`,
		"constraints.md": `# Constraints

<!-- Quais limites técnicos, de prazo ou de negócio valem para todo o trabalho? -->
`,
	};
}

/** The governance files (among those worth filling) that have no real content in `dir`. */
export function unfilledGovernanceFiles(dir: string): string[] {
	return GOVERNANCE_FILES_TO_FILL.filter((file) => !hasSubstantiveContent(join(dir, file)));
}

/** The doctor warning for the files not yet filled, or null when all have content. */
export function detectGovernanceNotFilled(workspaceDir: string): GovernanceNotFilled | null {
	const files = unfilledGovernanceFiles(workspaceDir);
	if (files.length === 0) return null;
	return {
		code: GOVERNANCE_NOT_FILLED,
		message: `Sem conteúdo ainda: ${files.join(", ")}.`,
		files,
		recovery:
			"Escreva ao menos uma linha de conteúdo em cada arquivo; o agente só passa a ler o que tem conteúdo.",
	};
}
