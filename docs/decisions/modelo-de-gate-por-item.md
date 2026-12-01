# Modelo de gate: decisão por item

**Date**: 2026-12-01
**Status**: accepted (retroativo: registra o que o ITEM-10 entregou, com os ACs da spec `gate-por-item` concluídos)
**Prioridade**: P0
**Itens relacionados**: ITEM-6, ITEM-10
**Specs relacionadas**: `gate-por-item`

## Context

Antes do ITEM-10, o arquivo de cada gate carregava um campo `status`. Um `approved` nesse arquivo valia para todos os itens ao mesmo tempo, e o comando `letra gate approve` o gravava. Uma única aprovação liberava qualquer item que passasse pelo gate, e um agente com acesso ao arquivo podia aprová-lo.

## Decision

- **A decisão mora no item.** Um gate humano só é atravessado por uma decisão registrada no próprio item, feita por uma identidade humana. O único caminho é `operation gate-decision` (CLI, MCP ou board), que exige identidade humana e assinatura (`gate.decision`).
- **O `status` global não vale nada.** O campo `status` dos arquivos de gate não libera passagem, handoff, orquestrador nem `flow phase run`, em nenhum tipo de gate (`human`, `automated`, `external`).
- **Falha fechada.** Sem decisão e sem check declarativo, o gate bloqueia com um `reasonCode` que diz o que fazer (`HUMAN_APPROVAL_REQUIRED`, apontando `operation gate-decision`).
- **O comando `letra gate approve` deixa de existir.**

## Alternatives considered

- **Manter o `status` global como atalho.** Recusada: uma aprovação sem item não diz o que foi aprovado e pode ser forjada por quem escreve o arquivo.
- **Aprovação por Run em vez de por item.** Recusada: a Run muda de dono e de estágio, o item é o que a pessoa aprova.

## Consequences

- Cada passagem por um gate humano deixa uma decisão auditável em `gateDecisions` da Run.
- Quem aprova precisa de uma identidade humana; o agente nunca consegue se passar por ela (ver [Modelo de executor](modelo-de-executor-agentrunner.md)).
- O ITEM-9 (sessão humana só para conexões locais) depende desta regra: a recusa sem sessão válida é a forma de impor "só humano decide".
- Gates antigos com `status: approved` deixam de liberar itens; quem dependia disso precisa registrar a decisão pelo item.
