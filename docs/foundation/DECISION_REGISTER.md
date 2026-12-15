# Registro de decisões

## Decisões constitucionais

| ID | Decisão | Estado |
|---|---|---|
| CON-001 | Identidade: opção C | Aprovada; redação validada em 15/12/2026 |
| CON-002 | Independência: opção C | Aprovada; redação validada em 15/12/2026 |
| CON-003 | Governança humana: opção C | Aprovada; redação validada em 15/12/2026 |
| CON-004 | Contratos de trabalho: opção C | Aprovada; redação validada em 15/12/2026 |
| CON-005 | Rastreabilidade e inteligência operacional: opção C | Aprovada |
| CON-006 | Local-first e soberania: opção C | Aprovada |
| CON-007 | Simplicidade e evolução: opção C | Aprovada |
| CON-008 | Autoridade e exceções: opção C | Aprovada |

Integração documental aprovada em 15/12/2026. Não há exceções aprovadas: ver [exceptions/](exceptions/README.md).

## Índice de ADRs

Os ADRs ficam abaixo da Constituição na hierarquia. Hoje estão em dois lugares.

**Versionados neste repositório** (`docs/decisions/`):

| ADR | Estado |
|---|---|
| [Modelo de evidência](../decisions/modelo-de-evidencia.md) | accepted |
| [Modelo de gate: decisão por item](../decisions/modelo-de-gate-por-item.md) | accepted |
| [Modelo de executor: AgentRunner](../decisions/modelo-de-executor-agentrunner.md) | proposed |

**Somente no workspace `letra-mvp`** (pasta `decisions/`, fora do git):

| ADR | Estado registrado |
|---|---|
| `workflow-como-fonte-unica-de-politica-e-sdlc-agentico-padrao.md` | accepted (29/11/2026) |
| `fila-priorizada-e-primitivas-de-fluxo-no-workflow.md` (+ `-itens.md`) | accepted (29/11/2026) |
| `nucleo-agnostico-a-fluxo.md` | accepted (10/12/2026) |
| `workspace-como-entidade-raiz-explicita.md` | accepted (09/12/2026) |
| `handoff-orientado-a-artefatos.md` | proposed |

Os ADRs só do workspace não são recuperáveis pelo git (CON-004.10, CON-008.10). Levá-los para `docs/decisions/` é uma decisão pendente.
