# ITEM-154 — validação da migração de estado

## Situação

AC1–AC5 concluídos no Letra. AC6 bloqueado, AC7 pendente. PR em rascunho por decisão do responsável humano. Os encerramentos dos ITEM-139 a 142 permanecem pendentes; a continuidade da implementação foi autorizada explicitamente.

## Prova na cópia do letra-mvp

O teste `storage/state-migration-copy.test.ts` copia a pasta de dados para uma home temporária. A migração recebe exclusivamente o caminho da cópia; o portão de gravação fica confinado a ela. Não foi executada migração no workspace original.

A aplicação recusou `WORKFLOW_CONTENT_TAMPERED` na versão publicada `workflow-c49f2461-720a-4dad-b4a3-79e76c8649ae/versions/v2.json`. O arquivo [item-154-migration-report.json](item-154-migration-report.json) contém a simulação e a recusa. A versão não foi reparada nem seu hash recalculado.

A comparação dos hashes do workspace vivo também detectou atividade concorrente. Por isso `originalUnchanged` é `false`: esse campo informa que não foi possível certificar uma origem quiescente, e não que a migração escreveu no original. Uma tentativa anterior identificou mudança de `health-record.json` durante a cópia. A prova deverá ser repetida com a versão íntegra e os escritores do workspace suspensos.

Para repetir, defina `LETRA_MIGRATION_COPY_SOURCE` e `LETRA_MIGRATION_COPY_REPORT` e execute o teste opt-in. O relógio do teste considera claims e leases expirados em 2100, sem editar seus registros na origem. O teste opt-in não é executado no CI comum.

## Evidências locais

- 76 testes focados aprovados: migração, contratos dos adaptadores, concorrência SQLite e portão de gravação.
- CLI publicada `@letra-ai/cli@0.15.0` executada em fixture migrada e home isolada: recusou sem alterar arquivos. O teste usa `LETRA_LEGACY_CLI` e não baixa pacotes no CI.
- Typecheck da CLI e da UI aprovado.
- A suíte completa no Windows registrou 184 arquivos aprovados, 4 com falhas e 1 ignorado; houve timeouts, falhas de limpeza EPERM e as falhas conhecidas de desempenho do session-log e do executor Codex. A comparação com a base é registrada no PR.

## Pendências para revisão

Restaurar a versão publicada íntegra por operação autorizada e repetir AC6. Completar AC7 com CI verde e comparação com a base. O handoff de entrega concluída ao reviewer não foi solicitado.
