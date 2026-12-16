# Interface de armazenamento do estado operacional

> ITEM-140 (130.5 do épico ITEM-130, decisão D7, "Em aberto 6"). Data: 2026-12-10.
> Código: `packages/cli/src/storage/`. Quem vai herdar: ITEM-141 (130.6, `node:sqlite`).

## Por que existe

Antes desta mudança, cada módulo que precisava do estado lia e gravava os arquivos do
workspace por conta própria: `workflow.json` por `loadWorkflow`/`saveWorkflow`, `runs.json`
por `execution-runs/store.ts`, `operations/idempotency.json` e as linhas de auditoria
direto em `domain-operations/service.ts`, que também montava planos de transação com
caminhos e hashes de arquivo. Trocar o meio de armazenamento (130.6) exigiria mexer em
todos esses chamadores.

Agora existe um módulo só, `storage/`, com uma interface pequena. Os chamadores falam em
estado, revisão e mudança; não falam em arquivo.

## A interface

```ts
interface OperationalStore {
  read(): StateSnapshot;                          // { workflow, runs, revision }
  apply<T>(change: StateChange<T>): T;            // uma mudança atômica
  recall(key: string): IdempotencyRecord | null;  // resposta gravada por idempotencyKey
  audit(): AuditEntry[];                          // trilha de auditoria, mais antiga primeiro
  appendAudit(entries: AuditEntry[]): void;       // auditoria fora de uma mudança de estado
  readDocument(key: string): string | null;       // snapshots referenciados por itens
  exclusive<T>(action: () => Promise<T>): Promise<T>; // segura o lock de escrita num trecho async
}

interface StateChange<T> {
  expectedRevision?: StateRevision;   // CAS opcional na revisão do armazenamento
  transactionId?: string;             // dedupe de auditoria e recuperação
  decide(current: StateSnapshot): Decision<T>;   // síncrono, dentro da transação
}

interface Decision<T> {
  result: T;
  workflow?: Workflow;                // undefined = não muda
  runs?: RunEntity[];
  documents?: Record<string, string>; // chave = caminho relativo com "/"
  audit?: AuditEntry[];
  remember?: { key: string; record: IdempotencyRecord };
}
```

Arquivos:

| Arquivo | Papel |
| --- | --- |
| `storage/operational-store.ts` | interface, tipos, `StorageError`, `stateRevision` |
| `storage/index.ts` | **ponto único de composição**: `operationalStore(root)` e `useOperationalStore(factory)` |
| `storage/memory-store.ts` | adaptador em memória |
| `storage/files/file-store.ts` | adaptador em arquivos (padrão) |
| `storage/files/*.ts` | detalhes do formato em arquivos: journal e lock, workflow e migrações antigas, auditoria JSONL, backups |
| `storage/contract/store-contract.ts` | suíte de contrato parametrizada |
| `storage/store-contract.test.ts` | roda o contrato em cada adaptador |
| `storage/operations-contract.test.ts` | roda a cadeia de operações de domínio em cada adaptador |

### Por que `apply(decide)` e não `read` + `write`

O chamador não orquestra "ler, mudar, gravar". Ele entrega uma função `decide` que recebe o
estado como está gravado naquele instante, com o lock de escrita na mão, e devolve o que
muda. O adaptador lê, chama `decide`, grava estado, documentos, auditoria e registro de
idempotência, tudo ou nada. Em SQLite isso é exatamente
`BEGIN IMMEDIATE; SELECT ...; decide(); INSERT/UPDATE ...; COMMIT`. É por isso que claim,
handoff e conclusão de AC podem virar uma transação no 130.6 sem mudar os chamadores.

Regras de `decide`:

- É síncrono. Não pode haver `await` entre a leitura e a gravação (o `node:sqlite` é
  síncrono, e um `await` dentro da transação abriria a janela que o CAS fecha).
- Pode ler o store (por exemplo, calcular a direção para comparar a revisão da direção).
- Não pode chamar `apply` de novo: a mudança interna seria sobrescrita pela externa.
- Lançar uma exceção aborta a mudança e nada é gravado.
- Uma decisão só com `result` não grava nada. Serve como leitura consistente (a direção
  usa assim) e como recusa.

## Revisão sha256

`stateRevision(state)` = `"sha256:" + sha256(JSON canônico de { workflow, runs })`. JSON
canônico: chaves ordenadas, `undefined` removido. A revisão depende só do conteúdo, nunca
da formatação do arquivo nem do adaptador. O mesmo estado tem a mesma revisão em memória,
em arquivos e em SQLite. O contrato prova isso ("computes the revision from content only").

São duas revisões diferentes, de propósito:

1. **Revisão da direção** (`AgentDirectionSnapshot.revision`, ITEM-39). É a que o agente
   envia como `expectedRevision` das operações. É uma projeção do estado mais o harness e as
   specs, e continua sendo calculada pelo domínio (`agent-direction/`).
2. **Revisão do armazenamento** (`StateSnapshot.revision`). É o CAS de baixo nível do store.

A operação compara a revisão da direção **dentro** de `decide`. Assim a comparação acontece
sob o lock, contra o estado gravado. A revisão do armazenamento fica disponível para quem
quer CAS puro sobre o estado (testes de contrato, `letra inspect`, `letra export`, e o SQLite
pode usá-la como coluna de versão).

## Conflito de `expectedRevision`

- **No store**: se `change.expectedRevision` não é a revisão gravada, `apply` lança
  `StorageError("REVISION_CONFLICT")` antes de chamar `decide`, e nada é gravado. A mensagem
  começa com `WORKSPACE_TRANSACTION_CAS_CONFLICT`, o prefixo que as operações já tratavam como
  `CAS_CONFLICT`.
- **Na operação**: `decide` recalcula a direção e lança `DIRECTION_STALE` se ela mudou desde
  a leitura. A operação devolve a mesma recusa de antes.
- Dois escritores que leram a mesma revisão: um ganha e o outro recebe o conflito. O contrato
  testa isso com um claim ("gives one claim to two writers that read the same revision").

`StorageError` tem quatro códigos: `REVISION_CONFLICT`, `BUSY` (lock com outro escritor;
`holder` diz se é este processo ou outro), `CORRUPT` (dado ilegível, por exemplo o arquivo
de idempotência) e `COMMITTED`. O `COMMITTED` só existe no adaptador de arquivos: a mudança
**é durável**, mas o adaptador falhou depois do ponto de commit (o marcador do journal). O
leitor seguinte vê a mudança inteira. O SQLite nunca lança `COMMITTED`.

## Idempotência

A operação calcula a impressão digital da entrada, como antes. Na mesma `Decision` que grava
o estado, ela passa `remember: { key, record }`. Estado e registro entram juntos, então um
replay nunca encontra um sem o outro. `recall(key)` devolve o registro exatamente como foi
gravado. A regra de replay (mesma impressão digital devolve a resposta gravada; outra devolve
`IDEMPOTENCY_KEY_CONFLICT`) continua no domínio.

## Claims com prazo

O claim do item (`claimedBy`, `claimExpiresAt`, ...) e o lease da Run (`lease.expiresAt`)
são campos do estado. O store os guarda exatamente como foram escritos (contrato: "keeps the
claim deadline exactly as written"). Se o claim está vivo ou expirado, quem decide é o
domínio (`hasLiveClaim`, `isRunActiveForDirection`) com o relógio que recebe. Assim o store
não tem relógio, e o prazo é o mesmo em qualquer adaptador. No SQLite, `claim_expires_at`
pode virar coluna indexada sem mudar a regra.

## Auditoria

- Dentro de uma mudança: `Decision.audit`. Entra com o estado, uma vez por transação. No
  adaptador de arquivos, o dedupe usa a linha inteira, para que a recuperação do journal não
  duplique a linha. Na memória, usa o `transactionId`.
- Fora de uma mudança (leitura de direção, eventos de sessão): `appendAudit`. Mesmo
  comportamento do `logEntry` de antes: append sob o lock de escrita.
- `audit()` devolve tudo, mais antigo primeiro. Os filtros de `letra log` continuam em
  `session-log.ts`, sobre essa lista.

## Atomicidade no adaptador de arquivos

- O layout do disco não mudou: `workflow.json`, `runtime/runs.json`,
  `operations/idempotency.json`, `session-log/AAAA/MM/DD.jsonl`, `reports/security/*.json`.
- Toda gravação é um arquivo temporário ao lado, com `wx`, seguido de `rename`. Leitor nunca
  vê arquivo pela metade.
- Uma mudança que toca mais de um arquivo passa pelo journal (`runtime/workspace-transaction.json`):
  `prepared`, depois `committed`, projeção e remoção. Quem lê antes recupera o journal
  pendente. É o mecanismo que já existia (ITEM-58/88), agora acessível só dentro de
  `storage/files/`.
- O lock de escrita é `runtime/workspace-transaction.lock`, com PID, retentativas e limpeza
  de dono morto (ITEM-58). Quem altera Runs também toma o lock antigo `runs.json.lock`, para
  conviver com um CLI mais velho que ainda o use (`RUN_STORE_BUSY`, como antes).
- Toda gravação do workflow mantém a cópia rotativa em `backups/` (ITEM-88).

## Ponto único de composição

`operationalStore(root)` em `storage/index.ts` é o único lugar que escolhe o adaptador. O
padrão é o de arquivos. `useOperationalStore(factory)` instala outro e devolve a função que
restaura o anterior. É assim que os testes usam a memória, e é assim que o 130.6 troca para
SQLite (trocar `fileStoreFactory` pelo factory do SQLite, ou escolher pela presença do
`letra.db`).

## Como plugar um adaptador novo (ITEM-141)

1. Implemente `OperationalStore` (por exemplo, `storage/sqlite/sqlite-store.ts`).
2. Em `storage/store-contract.test.ts`, acrescente
   `describeOperationalStoreContract("sqlite", () => ({ store, reopen, cleanup }))`.
   `reopen` deve abrir uma segunda conexão, como outro processo faria.
3. Em `storage/operations-contract.test.ts`, acrescente uma entrada em `ADAPTERS`. O teste
   final exige que as observações de todos os adaptadores sejam iguais.
4. Troque o padrão em `storage/index.ts`.

## Chamadores migrados (AC1)

- `loadWorkflow`/`saveWorkflow` (`commands/flow-init.ts`): `read().workflow` e
  `apply({ workflow, documents })`. Os snapshots preparados pela operação (ITEM-88) entram
  como `documents` na mesma mudança.
- `execution-runs/store.ts`: leitura e mudança das Runs por `read`/`apply`. A validação da Run
  continua no domínio.
- `domain-operations/service.ts`: passagem, decisão de gate, fechamento de Runs órfãs e
  fechamento de Runs ao concluir viraram uma `apply` cada, com a checagem da direção dentro
  de `decide`. Idempotência por `recall` e `remember`. O lock async (`withWorkspaceWriteLock`,
  claim) usa `exclusive`.
- `agent-direction/service.ts`: a leitura consistente da direção é uma `apply` que não grava.
- `session-log.ts`: `logEntry` usa `appendAudit`, e `loadSessionLog`/`queryLog` usam `audit()`.
- `security/snapshot-store.ts`: `readSnapshot` usa `readDocument`.
- Board (`flow-serve/routes/adapter-routes.ts`, `workspace-routes.ts`): leem pelo
  `loadWorkflow`. Antes usavam o `mtime` e o JSON do arquivo.
- `letra inspect` e `letra export` (novos, `commands/inspect.ts`) leem só pela interface.
- `commands/flow-workflow.ts` (`letra flow workflow tools/locations`) lia e gravava o arquivo
  sem lock. Agora usa `loadWorkflow`/`saveWorkflow`.
- `domain-operations/passage-transaction.ts` foi removido. Era código morto (nenhum import),
  com um segundo journal e uma gravação própria de `idempotency.json`.

O teste `architecture/state-through-store-interface.test.ts` falha se um módulo de operações,
direção, board, hooks, MCP ou resume importar `storage/files/` ou montar o caminho de um
arquivo de estado. Há três exceções com motivo: o guard de hooks compara caminhos, o board
observa o arquivo para saber de mudanças e o plano de setup mostra o arquivo que criaria.

## Adaptador SQLite (ITEM-141)

`storage/sqlite/` guarda o estado em `~/.letra/workspaces/<ws>/letra.db` (`node:sqlite`, WAL).

- **Escolha do adaptador:** `defaultStoreFactory` usa SQLite quando o workspace tem `letra.db` e arquivos nos demais. Um workspace novo (`letra init`) nasce com `letra.db` e sem `workflow.json`, `runs.json`, `session-log.json`, `workflow.v*.json` nem `backups/`. Não há migração.
- **Esquema:** `schema_meta`, `workflow_versions` (a definição como JSON, com `workflow_id`, `number`, `based_on_version_id`, `content_hash`), `workflow_head`, `items`, `runs`, `audit_log`, `idempotency`, `documents`. O JSON de cada linha é a única fonte; as colunas de consulta (estágio, claim, lease, status) são geradas dele e indexadas.
- **`apply`** é `BEGIN IMMEDIATE`, lê, `decide`, grava, `COMMIT`. O lock vem antes da leitura: dois processos que leram a mesma revisão são serializados, e o segundo lê o que o primeiro gravou. Não há arquivo de lock, journal nem checagem de PID.
- **`exclusive`** segura uma transação de escrita pela ação assíncrona; `apply` dentro dela vira SAVEPOINT. Uma `apply` chamada de dentro de um `decide` do mesmo processo (a direção lê assim) entra na transação aberta.
- **Claim:** item e Run entram numa `apply` só (`claimOperation`); a direção é comparada de novo dentro dela, sob o lock.
- **Documentos:** `readDocument`/`documents` guardam os snapshots de Security e o registro de saúde (`health-record.json`).
- **Node:** `engines >=22.13`, checado em `runtime/enforce-node-version.ts` antes de qualquer outro import; `node:sqlite` só é carregado em `storage/sqlite/node-sqlite.ts`, depois de instalar o filtro de `process.emitWarning` que cala só o `ExperimentalWarning` do SQLite.

### Ainda fora da interface (fora do AC1, para o 130.6)

Estes módulos ainda leem `workflow.json` direto. Não fazem parte dos chamadores do AC1, mas
o 130.6 precisa migrá-los antes de parar de criar o arquivo (AC6 do 130.6):
`diagnostics/detectors/*` (harness-stale, missing-spec-link, stage-drift, cross-spec-dep,
spec-code-drift), `commands/init.ts` e `workspace/index.ts` (gravam o workflow inicial
na criação do workspace), `commands/spec-lint.ts`, `security/scoped-review.ts`
(`resolveSecurityExecutionRoot`), `spec-catalog/service.ts` (`mtime`) e
`flow-serve/automation-runtime.ts` (watch).

O claim (`claimOperation`) ainda grava o item e a Run em duas chamadas dentro de um
`exclusive`, com desfazer em caso de falha (ITEM-58). Com o SQLite, isso pode virar uma
`apply` só, que devolve `workflow` e `runs` juntos. A interface já permite isso.

## Alternativas descartadas

1. **Repositórios por entidade** (`items.get/put`, `runs.get/put`, `audit.append`). Seria uma
   interface larga e rasa, e devolveria ao chamador a orquestração da transação, que é
   justamente o que o SQLite precisa controlar. Descartada.
2. **`read()` + `write(state, expectedRevision)`** (CAS puro, sem callback). É simples, mas a
   decisão roda fora do lock. Sob concorrência, isso vira um laço de nova tentativa em cada
   chamador, e a checagem da revisão da direção (que é do domínio) não pode rodar dentro da
   transação. Descartada. O `expectedRevision` opcional cobre quem quer CAS puro.
3. **Unidade de trabalho async** (`transaction(async tx => ...)`). Permitiria `await` dentro
   da transação, e isso o `node:sqlite` síncrono não suporta sem segurar a conexão durante
   I/O arbitrário. Descartada. O que precisa de async (validação, geração de adapters) usa
   `exclusive`, que serializa escritores sem prometer atomicidade.
4. **Revisão = hash dos bytes do arquivo** (como o CAS antigo do journal). Muda com a
   formatação e não existe em SQLite. Descartada a favor do hash do JSON canônico.
5. **Expor o journal e o lock na interface** (`commitTransaction(plan)` com caminhos). Era o
   que `service.ts` fazia. Vaza o formato de arquivos para o domínio. Descartada.
6. **Trocar a revisão da direção pela revisão do armazenamento.** A revisão da direção
   cobre harness e specs, que não são estado operacional, e é contrato público (ITEM-39/40).
   Mantidas as duas.
