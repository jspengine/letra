# ITEM-154 — validação da migração de estado

## Situação

AC1 a AC7 concluídos no Letra. A revisão R1 (`REVIEW_ITEM-154_R1.md`) reprovou por dois achados, e a R2 (`REVIEW_ITEM-154_R2.md`) por quatro. Os dois retrabalhos estão descritos no fim deste documento.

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

## Retrabalho da R1

### P1: queda no meio da migração

A migração agora grava um diário, `migration-journal.json`, pelo portão de escrita, a cada fase que alcança:

1. `started`;
2. `backup-verified`;
3. `database-verified`;
4. `moved:<arquivo>`, uma por arquivo de estado movido;
5. `installed`.

O diário traz o id, o ator, o PID, os nomes relativos do banco temporário e do backup, e o manifesto sha256 tirado antes do início.

Na execução seguinte, `applyStateMigration` recupera antes de qualquer outra coisa:
- **Banco já instalado** (fase `installed`, ou `letra.db` com a marca da migração): apaga o diário e responde "já migrado".
- **Antes disso:** devolve os arquivos de `legacy-0.15/` ao lugar, apaga o banco temporário (com `-wal`/`-shm`) e o backup parcial, confere cada arquivo com o manifesto e então migra de novo. O resultado traz `recovery: { phase, outcome }`.
- **A trava deixada pelo processo morto** é removida ao tomar a trava do workspace. Isso acaba com o `WORKSPACE_BUSY` da R1.
- **Recusas com o procedimento manual a partir do backup (`MIGRATION_INTERRUPTED`):**
  - diário ilegível;
  - arquivo de estado ao mesmo tempo na pasta de dados e em `legacy-0.15/`;
  - arquivo em `legacy-0.15/` que a migração não moveu;
  - arquivo restaurado que não confere com o manifesto.

  A recusa por arquivo duplicado é checada antes de mover qualquer coisa.
- **Diário de um processo ainda vivo:** recusa com `MIGRATION_IN_PROGRESS` e não toca em nada.
- **Simulação (sem `--apply`):** com um diário presente, recusa com `MIGRATION_INTERRUPTED` e não grava nada.

A prova está em `storage/state-migration-recovery.test.ts`, com 18 testes. Cada um roda a migração num processo filho e o mata com `SIGKILL` logo depois da fase, de modo que nenhum `catch` ou `finally` roda:
- **Antes da instalação:** em cada uma das 7 fases, com `letra.db` ausente. Também em duas fases com `letra.db` de 0 bytes e em duas com `letra.db` só com esquema. A recuperação devolve a pasta de dados igual byte a byte à original, e a migração seguinte confere em todas as entidades.
- **Depois da instalação:** com `letra.db` ausente, de 0 bytes e só com esquema. A recuperação só conclui, e a execução seguinte responde "já migrado" sem mudar nada.
- **Recusas:** processo vivo, arquivo duplicado e diário ilegível deixam tudo no lugar. A única exceção é a trava do processo morto, que é removida.

Sondagens temporárias, cada uma revertida depois:

| Defeito injetado | Testes que falharam |
|---|---|
| Recuperação desligada | 17 de 18 |
| Backup parcial deixado para trás | 10 |
| Um arquivo não devolvido ao lugar | 7 |
| Sem checar se o processo da migração está vivo | 1 |

### P2: caminho absoluto no relatório

O relatório, a auditoria e o documento gravados no `letra.db` indicam o backup pelo nome da pasta (`migration-backup-<id>`), relativo à pasta de dados.

`storage/state-migration-command.test.ts` roda o comando real `workspace migrate-state --apply`. Só a checagem de "humano no terminal" é substituída por um stub; a migração é real. O teste confere três coisas:
- o backup impresso é relativo e existe;
- nem a saída, nem a auditoria, nem o documento, nem os bytes do `letra.db` contêm o caminho da pasta de dados, em nenhuma das três grafias (crua, escapada em JSON e com barras normais);
- a saída não passa por nenhuma sanitização feita pelo teste.

Com o caminho absoluto de volta numa sondagem, o teste falha.

O relatório do AC6 (`item-154-migration-report.json`) foi gerado antes desta correção. Por isso ele traz o caminho temporário redigido como `<isolated-copy>`, e não o nome relativo. Os números e hashes não mudam.

### Qualidade do retrabalho

- `npm run typecheck`: código 0.
- `npm test` no Windows: 1.994 aprovados e 4 com falha.
  - Falharam os mesmos três arquivos de antes: `codex-executor` e o desempenho de `session-log`, já conhecidos no Windows, e `flow-serve.integration` por carga.
  - Rodados isolados, `flow-serve.integration` e todo o `storage` passam: 134 aprovados.
- Biome nos arquivos da migração: nenhum erro. Os 7 avisos de `!` já existiam.

## Retrabalho da R2

A R2 apontou defeitos no caminho de erro dentro do próprio processo. A recuperação depois de uma queda já estava certa.

### Uma rotina só para desfazer (AC3 e AC4)

`rollBack` passa a ser usada pelos dois caminhos: o erro no próprio processo e a recuperação depois de uma queda. Ela segue esta ordem:

1. **Antes de mover qualquer coisa,** levanta todos os motivos de recusa:
   - arquivo de estado ao mesmo tempo na raiz e em `legacy-0.15/`;
   - arquivo em `legacy-0.15/` que a migração não moveu;
   - original que não confere com o manifesto, conferido onde ele está agora: na raiz, ou em `legacy-0.15/` se já foi movido.

   Qualquer um deles recusa com `MIGRATION_INTERRUPTED` e "Nada foi alterado".
2. **Desfaz:** devolve os arquivos, apaga `legacy-0.15/` e o banco temporário.
3. **Confere de novo** os originais, agora no lugar.
4. **Só então** apaga o backup e o diário.

Se uma falha acontecer no meio, a migração responde `ROLLBACK_INCOMPLETE`, mantém o backup e o diário, e uma nova execução continua de onde parou.

Depois de `installed = true`, um erro nunca desfaz nada. Isso vale para a gravação da fase `installed` e para a remoção do diário. A migração responde `MIGRATION_FINALIZE_FAILED` e mantém `letra.db`, `legacy-0.15/`, o backup e o diário. A execução seguinte só conclui.

### Diagnóstico e procedimento manual (AC5)

- **Processo ativo no diário:** a migração recusa com `MIGRATION_IN_PROGRESS` e não mexe em nada. A mensagem não manda encerrar o processo e explica que o número pode ter sido reaproveitado por outro programa. A pessoa confirma isso com `--interrupted-pid <pid>`, que libera só aquele número.
- **O procedimento manual depende da situação:**
  - **Sempre começa por** parar o board, os agentes e as outras sessões, e por copiar a pasta de dados como está.
  - **Sem diário:** só serve um backup com `manifest.sha256.json` cujos arquivos confiram. Se nenhum conferir, a orientação é não apagar nada e pedir ajuda.
  - **Nada movido ainda:** a raiz é o estado vigente, então o backup não deve ser copiado por cima dela. Na fase `started`, o backup nem estava completo.
  - **Arquivos já movidos:** o backup é conferido com o manifesto antes de ser usado.
  - **Em todos os casos,** os hashes restaurados são conferidos antes de apagar qualquer coisa.

### Provas

Os testes novos estão em `state-migration-recovery.test.ts`, que passou a ter 35 testes, e em `state-migration-command.test.ts`, com 2. Eles provam por injeção determinística e por retrato sha256 da pasta inteira:

- **Erro ao gravar `installed`,** com `letra.db` ausente, de 0 bytes e só com esquema: banco, legado e backup íntegros, e a execução seguinte conclui sem alterar nada.
- **Erro ao remover o diário** depois de instalar: o mesmo resultado.
- **Exceção antes da instalação,** nos três destinos: a pasta volta igual byte a byte.
- **Original movido e alterado:** recusa sem mover nada, e o backup e o diário ficam.
- **Falha no meio da devolução:** o backup e o diário ficam, e uma nova execução volta à pasta original.
- **Arquivo devolvido com outro conteúdo:** `ROLLBACK_INCOMPLETE`, e o backup e o diário ficam.
- **Recusas sem efeito:** arquivo duplicado, arquivo estranho, original divergente na raiz, original divergente em `legacy-0.15/` e diário ilegível. Cada uma é provada na recuperação e na aplicação, e só a trava do processo morto é removida. A simulação com diário não grava nada.
- **Mensagens reais:**
  - processo ativo, também pelo comando `migrate-state --apply` de verdade, seguido de `--interrupted-pid`;
  - diário ilegível;
  - nada movido;
  - arquivos movidos.

Sondagens temporárias, cada uma revertida depois. Rodaram as suítes de migração, com 50 testes:

| Defeito reintroduzido | Testes que falharam |
|---|---|
| Erro depois da instalação desfaz (P1-A) | 4 |
| Sem a conferência antes de mover (P1-B, P2-A) | 7 |
| Sem a recusa por arquivo estranho (P2-A) | 1 |
| Backup apagado antes da conferência final | 1 |
| Mensagem volta a mandar encerrar o processo (P2-B) | 2 |
| `--interrupted-pid` ignorado | 2 |

### Qualidade do retrabalho da R2

- `npm run typecheck`: código 0.
- `npm test` no Windows: 2.006 aprovados e 10 com falha.
  - Rodados isolados (`--maxWorkers=1`), `flow-serve.integration`, `domain-operations`, `security/adversarial-agent`, `workspace/entry` e todo o `storage` passam.
  - Continuam falhando só as duas conhecidas do Windows: `codex-executor` e o desempenho de `session-log`.
- Biome: nenhum erro nos arquivos alterados. Os 7 avisos de `!` já existiam.
