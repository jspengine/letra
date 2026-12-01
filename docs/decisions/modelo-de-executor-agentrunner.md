# Modelo de executor: AgentRunner

**Date**: 2026-12-01
**Status**: proposed (não há implementação do `AgentRunner`; só o contrato e a identidade já existem)
**Prioridade**: P1
**Itens relacionados**: ITEM-6, ITEM-96
**Specs relacionadas**: `executor-por-sessao`

## Context

O orquestrador precisa iniciar um agente numa Run e saber o que aconteceu com ele, qualquer que seja o runtime (Claude Code, Codex, OpenCode ou um executor externo). Hoje isso não é uma interface: o termo `AgentRunner` só aparece no backlog, e já houve acoplamento a um runtime, como o `--executor opencode` fixo que a spec `executor-por-sessao` (ITEM-96) aponta como problema.

O que já existe é a identidade: cada sessão de agente tem um `executorId` próprio e estável (spec `executor-por-sessao`), e a operação `execution_event` já aceita os estados `started`, `heartbeat`, `succeeded` e `failed`.

## Decision

- **`AgentRunner` é um contrato, não um runtime.** O orquestrador inicia um executor numa Run e recebe dele os eventos `started`, `heartbeat`, `succeeded` e `failed` (os mesmos de `execution_event`), sem fixar qual runtime roda.
- **A identidade do `AgentRunner` é o `executorId` da sessão** (por exemplo `claude-code:<sessão>`), derivado do runtime e do id da sessão.
- **Nunca é humano.** O `executorId` nunca assume `human:...`; a regra `ACTOR_IDENTITY_MISMATCH` continua valendo.
- **Sem implementação neste ADR.** A implementação, o protocolo de executor externo e a escolha de runtime ficam para itens próprios.

## Alternatives considered

- **Um adaptador por runtime dentro do orquestrador.** Recusada: o orquestrador passa a conhecer cada runtime e cada novo runtime exige mudar o núcleo.
- **Ficar sem contrato e só usar `execution_event`.** Recusada: o evento diz o que aconteceu, mas ninguém define quem inicia o executor nem como o orquestrador o encontra.

## Consequences

- Qualquer runtime que cumpra o contrato e use um `executorId` por sessão pode ser orquestrado, sem mudar o núcleo.
- Como o ADR é `proposed`, ele vira dívida se o protocolo de executor externo tomar outro caminho; precisa ser reavaliado antes de a implementação começar.
- Este ADR não muda comportamento algum do produto hoje.
