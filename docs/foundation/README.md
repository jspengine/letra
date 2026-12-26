# Fundação normativa do Letra

Esta pasta é a fonte normativa única e versionada do desenvolvimento do Letra. Vale para humanos e para qualquer agente, seja qual for a ferramenta.

| Documento | Papel |
|---|---|
| [CONSTITUTION.md](CONSTITUTION.md) | Princípios CON-001 a CON-008. Topo da hierarquia |
| [PRODUCT_VISION.md](PRODUCT_VISION.md) | Visão normativa do produto e estratégia de validação |
| [GOVERNANCE.md](GOVERNANCE.md) | Hierarquia, autoridade, gates, autonomia e exceções |
| [DECISION_REGISTER.md](DECISION_REGISTER.md) | Decisões constitucionais e índice dos ADRs |
| [exceptions/](exceptions/README.md) | Registro de exceções aprovadas |
| [../process/](../process/SESSION_PROTOCOL.md) | Protocolo de sessão, checklist de conformidade, SDLC de referência, critérios de workflow, [release](../process/RELEASE.md), [lições](../process/LESSONS.md) |
| [../templates/](../templates/ADR_TEMPLATE.md) | Modelos de ADR, exceção e especificação |

## Hierarquia

Constituição > visão > políticas > ADRs > roadmap > especificações > planos > instruções de sessão.

Um documento de nível inferior que contradiga um superior não vale nesse ponto. O conflito é explicitado e levado ao humano antes da execução (CON-008.04).

## Como um agente encontra esta fonte

O Letra entrega a Constituição pelo canal que já é neutro em relação à ferramenta: a direção do harness.

1. `get_direction` (ou `letra direction --json`) lista `constitution.md` do workspace como referência de governança, com SHA-256, e informa a versão em `governanceReferences[].version`.
2. Esse `constitution.md` é um **espelho** deste diretório (ver abaixo), porque a direção só lista arquivos do workspace.
3. Os arquivos de instrução (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.hermes/instructions.md`, regras do Cursor) são gerados por `letra sync` e não carregam conteúdo normativo. Não os edite à mão: a próxima sincronização sobrescreve.

Um agente que não encontrar a Constituição, ou só encontrar `version: unknown`, informa isso e não executa mudança material (CON-008.02).

## Regra de espelho

- A fonte é `docs/foundation/CONSTITUTION.md` neste repositório.
- O `constitution.md` do workspace começa com `**Version:**`, o commit e o SHA-256 da fonte que espelha, seguido do texto integral.
- Abaixo do texto constitucional, o espelho pode ter seções subordinadas do workspace ("Regras do workspace", "Políticas operacionais"). Elas valem abaixo da Constituição.
- Toda nova versão da Constituição atualiza o espelho no mesmo ciclo. Enquanto não houver verificação automática, a conferência é manual: o SHA-256 do corpo constitucional no espelho deve bater com o da fonte.

## Outros documentos de visão

Estes textos continuam válidos como contexto, subordinados a [PRODUCT_VISION.md](PRODUCT_VISION.md) e à Constituição:

- [README.md do repositório](../../README.md): apresentação pública do produto.
- [visao-camada-organizacional.md](../architecture/visao-camada-organizacional.md): visão de longo prazo, fora do MVP.
