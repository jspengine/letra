# ITEM-154 — validação da migração de estado

## Situação

AC1 a AC6 concluídos no Letra. AC7 (qualidade) tem a verificação registrada abaixo.

## Prova na cópia do letra-mvp (AC6)

O teste `storage/state-migration-copy.test.ts` copia a pasta de dados para uma home temporária. A migração recebe só o caminho da cópia, e o portão de gravação fica confinado a ela. Nenhuma migração foi executada no workspace original.

Execução de 17/12/2026, às 14:05 UTC:

- **Origem parada.** O board (`letra flow serve`) foi fechado e nenhum outro processo gravou no workspace durante a prova. Isso foi conferido por 45 s antes da execução, sem nenhum arquivo modificado.
- **Resultado.** A simulação e a aplicação conferem em todas as entidades, e `originalUnchanged: true`: os sha256 de todos os arquivos do original são iguais antes e depois.

| Entidade | Origem | Destino | sha256 |
| --- | ---: | ---: | --- |
| items | 158 | 158 | igual |
| runs | 93 | 93 | igual |
| log | 56.740 | 56.740 | igual |
| idempotency | 224 | 224 | igual |
| documents | 103 | 103 | igual |
| workflowVersions | 13 | 13 | igual |

A `stateRevision` é igual na origem e no destino. O relatório completo está em [item-154-migration-report.json](item-154-migration-report.json), sha256 `abbc2027ec493ea05329860ddf112cf55d3e3b8b2c22d9acc2322afbdcf409ed`. O caminho temporário da cópia aparece nele como `<isolated-copy>`.

**Primeira tentativa (rascunho do Codex):** recusada com `WORKFLOW_CONTENT_TAMPERED`, como deveria. A versão publicada v2 do workflow do letra-mvp tinha sido editada à mão depois da publicação: o nome da etapa `Design` virou `SPEC` e mudaram duas preferências de executor. Também havia uma cópia `versions/v2-back.json`. Com autorização humana, a v2 voltou ao conteúdo publicado, que é o de `draft-revisions/r1.json` e confere com o `contentHash` gravado. O `v2-back.json` saiu de `versions/`. As cópias dos arquivos alterados ficaram fora do workspace. Por isso a contagem de versões caiu de 14 para 13. O hash não foi recalculado.

Para repetir a prova, defina `LETRA_MIGRATION_COPY_SOURCE` e `LETRA_MIGRATION_COPY_REPORT` e execute o teste opt-in com os escritores do workspace parados. O relógio do teste considera claims e leases expirados em 2100, sem editar os registros na origem. O teste opt-in não roda no CI comum.

## Qualidade (AC7)

- `npm run typecheck`: código 0.
- `npm test` no Windows, com a branch atualizada com o `main` (#121 e #122): 1.975 testes aprovados e 4 com falha.
  - Duas falhas são as conhecidas do Windows: `orchestrator/codex-executor.test.ts` e o desempenho de `session-log.test.ts`.
  - As outras duas, em `commands/flow-serve.integration.test.ts`, foram de carga: isolado (`--maxWorkers=1`), o arquivo passa com 20/20.
- Biome nos 7 arquivos `.ts` alterados (cópias LF): nenhum erro.
- CI do PR: ver os checks do último push.
