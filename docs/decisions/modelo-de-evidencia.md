# Modelo de evidência

**Date**: 2026-12-01
**Status**: accepted (registra o modelo que o código já tem; a regra do `exitCode` obrigatório ainda não está implementada)
**Prioridade**: P1
**Itens relacionados**: ITEM-6
**Specs relacionadas**: `registro-das-tres-decisoes-m0`

## Context

Concluir um AC e passar por um gate dependem de provas do que foi feito. Hoje a operação `submit_evidence` aceita registros tipados, mas a regra de produto por trás deles (o que conta como prova, quem pode registrar, até onde ela alcança) não estava escrita. Sem ela, "o teste passou" pode ser só texto.

## Decision

- **Registro tipado.** Cada evidência tem um `kind`: `diff`, `file`, `command`, `test` ou `artifact`. `source` e `value` são obrigatórios; `observedAt`, `sha256` e `exitCode` são opcionais no código atual.
- **Só quem tem claim.** A evidência exige claim vigente do executor: actor, executor e lease válidos. Sem claim é `CLAIM_REQUIRED`; com lease vencido é `CLAIM_EXPIRED`.
- **Confinada ao workspace.** Para `file`, `diff` e `artifact`, o `value` é um caminho que precisa ficar dentro do workspace e não pode ser link simbólico.
- **`exitCode` obrigatório em `command` e `test`.** Uma evidência de execução sem código de saída não prova que passou. Esta é uma regra nova: o código atual ainda não a impõe.

## Alternatives considered

- **Evidência em texto livre.** Recusada: não dá para validar nem comparar entre Runs.
- **`sha256` obrigatório em tudo.** Recusada por ora: comandos e testes não têm um arquivo para hashear, e o custo recai sobre o agente sem ganho proporcional.

## Consequences

- A prova de um teste ou comando passa a ser verificável pelo código de saída.
- **Requer item de código:** tornar `exitCode` obrigatório em `command` e `test` em `submitEvidenceOperation` (`packages/cli/src/domain-operations/service.ts`). Este ADR não cria esse item.
- Agentes e a documentação do harness precisam informar o `exitCode` nas evidências de execução depois que a regra entrar.
- Evidências de execução registradas antes da regra continuam válidas; a regra vale para as novas.
