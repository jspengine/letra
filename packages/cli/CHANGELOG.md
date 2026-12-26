# Changelog

## Não publicado

### Novidades

- O gate de saída de um estágio pode declarar comandos, e o Letra os executa antes de liberar a passagem (ITEM-172). Os comandos fazem parte da versão publicada do fluxo, no campo `gate` do estágio, e a publicação recusa uma declaração inválida:

  ```json
  {
    "id": "code-reviewed",
    "type": "automated",
    "check_type": "commands",
    "commands": [
      { "id": "tipos", "run": ["npm", "run", "typecheck"], "timeoutSeconds": 300 },
      { "id": "testes", "run": ["npm", "test"], "timeoutSeconds": 1800 }
    ]
  }
  ```

  Quem tem o claim do item executa os comandos a partir da pasta de código, que pode ser um worktree e não pode ter mudanças sem commit. Pelo MCP, a ferramenta é `run_gate_checks`, com a pasta em `root`. Pela CLI:

  ```bash
  letra operation run-gate-checks <ITEM-ID> --actor <papel> --executor <executor> --expected-revision <revisão> --reason "Conferir antes de passar"
  ```

  O resultado vale para o commit testado. Um novo commit, uma mudança sem commit ou outra versão do fluxo exige executar de novo. Um gate com comandos sempre bloqueia a passagem, mesmo com `blocksHandoff: false` no harness. Sem a chave `commands`, nada muda.

  A pasta é comparada com o conteúdo do commit, e não só com o que o `git status` mostra: uma mudança escondida com `git update-index --assume-unchanged` ou `--skip-worktree` também recusa, e por isso um checkout parcial (sparse) não serve para executar o gate. Um arquivo novo que o git ignora não conta como mudança.

  No tempo esgotado, o Letra encerra tudo o que o comando iniciou, mesmo um processo que abriu outra sessão. No Windows ele usa o Windows PowerShell para isso; no Linux, o Perl (`/usr/bin/perl`), e sem ele o comando não é iniciado. No macOS o encerramento alcança só o grupo de processos do comando. Ficam de fora os processos que o comando pede a outro serviço para iniciar (Agendador de Tarefas, systemd, Docker) e os que rodam como outro usuário.

  Na saída guardada, o valor de toda variável de ambiente cujo nome contém `TOKEN`, `SECRET`, `PASSWORD` ou `KEY` aparece como `<oculto>`, por mais curto que seja. Um valor transformado pelo comando, por exemplo em base64, não é reconhecido.

## 0.16.1

Correções do passo a passo da 0.16.0 e da migração do estado, sem quebra de compatibilidade. Quem já migrou para o `letra.db` não precisa fazer nada além de atualizar. Quem ainda não migrou segue o passo a passo da seção 0.16.0 abaixo, que agora traz os comandos corretos. Uma migração interrompida na 0.16.0 continua recuperável pela 0.16.1.

### Correções

- Passo a passo da 0.16.0: os exemplos publicados no pacote 0.16.0 punham a opção `--workspace` antes de `workspace migrate-state`, mas a CLI não tem essa opção global e recusa com `unknown option '--workspace'`. O certo é indicar o workspace pela variável `LETRA_WORKSPACE`, como está corrigido na seção 0.16.0 abaixo. O exemplo de `folder add` também omitia o `--workspace <nome>`, que ele exige. Os comandos antigos não alteram nada: eles param antes de ler o workspace (ITEM-142).
- ITEM-154: a recuperação de uma migração interrompida com o diário legível guarda uma cópia da trava deixada pelo processo encerrado em `runtime/workspace-transaction.lock.stale-<pid>-<horário>` antes de retirá-la, e aceita o `--interrupted-pid` que a própria recusa `MIGRATION_IN_PROGRESS` recomenda. Antes, a trava era apagada sem cópia, e o comando recomendado respondia `WORKSPACE_TRANSACTION_BUSY`. Se a recuperação recusar, a trava volta ao lugar como estava.

### Segurança

Correções da análise de segurança da migração (ITEM-154):

- O diário `migration-journal.json` é conferido por inteiro antes de a recuperação agir sobre ele. O banco temporário e o backup que ela remove precisam ter os nomes que o id da migração dá a eles. Fase, PID e hashes precisam ser válidos, e cada arquivo do manifesto precisa ser um caminho relativo dentro da pasta de dados, sem ser artefato da migração. Um diário legível mas incoerente é recusado sem alterar nada. Antes, um diário corrompido podia apontar a limpeza para um arquivo ou uma pasta original do workspace.
- A migração não retira mais a trava por conta própria. Ela guarda uma cópia da trava do processo encerrado em `.stale-<pid>-<horário>`, confere que a cópia é dessa trava, e a retirada fica com a aquisição normal da trava, a mesma de todos os gravadores. O PID confirmado com `--interrupted-pid` é repassado a essa aquisição. Uma trava que outro gravador pegou nesse meio-tempo nunca é movida nem apagada pela migração, e o caminho nunca fica livre por causa dela. Na recusa, a trava é devolvida com criação exclusiva e nunca sobrescreve uma trava nova. Tornar atômica a retirada compartilhada por todos os gravadores é o ITEM-163.
- O banco SQLite e seus arquivos `-wal`, `-shm` e `-journal` não são abertos quando são links ou quando apontam para fora da pasta de dados (`DATABASE_LINK_REFUSED`). O banco temporário da migração fica numa pasta nova e privada, `migration-<id>/` (permissão 0700), criada com exclusividade antes de abri-lo. Se já houver algo nesse nome, a migração recusa com `MIGRATION_TEMPORARY_TAKEN`, não abre nada e não apaga nada do que estava lá. O diário registra quando a pasta e o banco foram criados pela própria migração, e só então a limpeza ou a recuperação os removem. Risco aceito em 18/12/2026: o `node:sqlite` abre o banco pelo nome, então outro processo do mesmo usuário ainda consegue trocar o arquivo entre a conferência e a abertura. Esse processo já poderia alterar o workspace de qualquer forma. Diários gravados pela 0.16.0, com o banco temporário na raiz, continuam recuperáveis.
- As mensagens de erro de `letra workspace migrate-state` não mostram caminhos da máquina. A pasta de dados, o workspace e a pasta pessoal aparecem como `<pasta de dados>`, `<workspace>` e `~`, e o resto do caminho continua para orientar a recuperação. A recusa `WORKFLOW_CONTENT_TAMPERED` nomeia a versão divergente pelo caminho relativo.

## 0.16.0

**Quebra de compatibilidade.** O estado operacional passa de arquivos para SQLite. O comando de migração preserva o histórico da 0.15; não apague `~/.letra`.

### Como atualizar

1. Atualize o Node para 22.13 ou superior.
2. Encerre os agentes e servidores antigos. Não pode haver claim vigente nem Run com lease ativo.
3. No workspace existente, confira a simulação. Indique o workspace pela variável `LETRA_WORKSPACE`, com o nome da pasta dele em `~/.letra/workspaces`:

   ```bash
   # Linux, macOS, WSL e Git Bash
   LETRA_WORKSPACE=<nome> letra workspace migrate-state
   ```

   ```powershell
   # PowerShell
   $env:LETRA_WORKSPACE = "<nome>"
   letra workspace migrate-state
   ```

   ```bat
   :: Prompt de comando (cmd)
   set LETRA_WORKSPACE=<nome>
   letra workspace migrate-state
   ```

4. Em um terminal humano, aplique. No PowerShell e no cmd, a variável continua valendo na mesma janela:

   ```bash
   # Linux, macOS, WSL e Git Bash
   LETRA_WORKSPACE=<nome> letra workspace migrate-state --apply
   ```

   ```powershell
   # PowerShell e cmd, na mesma janela do passo 3
   letra workspace migrate-state --apply
   ```

No WSL, rode a CLI pelo Windows ou aponte `HOME` para o seu perfil do Windows: `HOME=/mnt/c/Users/<usuário> LETRA_WORKSPACE=<nome> letra workspace migrate-state`. Sem isso, a CLI procura os workspaces em `~/.letra` do Linux e responde `WORKSPACE_REQUIRED`.

Depois de aplicar, só reabra o board, os agentes e os servidores MCP com a 0.16. A 0.15 não lê o `letra.db` e não encontra mais o estado. Isso vale também para cópias da CLI que um cliente mantém por conta própria (por exemplo, um runtime MCP instalado à parte): atualize-as antes de reabrir.

A aplicação cria um backup integral com manifesto SHA-256, grava e confere um banco temporário e só então instala `letra.db`. Os arquivos antigos de estado ficam intactos em `legacy-0.15/`. Specs, versões publicadas e `workspace.json` permanecem no lugar. Um banco existente com estado ou uma versão publicada com `contentHash` divergente recusam a migração; restaure a versão íntegra pelo procedimento autorizado antes de tentar novamente. Rodar novamente informa “já migrado”.

Se a migração for interrompida (queda de energia, processo encerrado, erro de disco), rode `migrate-state --apply` de novo. Um diário em `migration-journal.json` registra a fase em que ela parou.

- **Banco já instalado:** a nova execução só conclui, sem desfazer nada. Os arquivos `letra.db`, `legacy-0.15/` e o backup ficam como estão. Um erro depois da instalação responde `MIGRATION_FINALIZE_FAILED` e também não desfaz nada.
- **Banco ainda não instalado:** a nova execução confere cada arquivo original com o manifesto tirado antes do início, esteja ele na raiz ou em `legacy-0.15/`. Só então devolve os arquivos ao lugar e apaga o banco temporário. O backup e o diário são apagados por último, depois de os arquivos devolvidos conferirem de novo.
- **Recusas (`MIGRATION_INTERRUPTED`):** um arquivo divergente, duplicado ou estranho em `legacy-0.15/` recusa sem mudar nada. Uma falha no meio da devolução mantém o backup e o diário, e uma nova execução continua de onde parou.
- **Procedimento manual:** a recusa traz o passo a passo de acordo com a fase em que a migração parou. Ele sempre começa por parar o board, os agentes e as outras sessões, e por copiar a pasta de dados como está.
- **Processo ativo:** se o diário aponta um processo que ainda está ativo, a migração recusa com `MIGRATION_IN_PROGRESS` e não mexe em nada. Pode ser a migração ainda em andamento, ou outro programa que recebeu o mesmo número depois de uma queda. Não encerre esse processo. Depois de confirmar que ele não é a migração, rode `migrate-state --apply --interrupted-pid <pid>`.
- **Diário ilegível:** a recusa decide pela marca da migração no `letra.db`. Com a marca, a migração foi instalada: não restaure o backup, apague só o diário. Sem a marca, restaure a partir de um backup cujo manifesto confira, nunca apagando o `letra.db`. Quando o banco não permite concluir, a orientação é não mexer em nada e pedir ajuda.
- **Trava deixada por uma migração encerrada:** a próxima execução guarda uma cópia de `runtime/workspace-transaction.lock` em `runtime/workspace-transaction.lock.stale-<pid>-<horário>` e retira a trava, mas só quando o processo dono já terminou. Se ele ainda está ativo, a recusa `WORKSPACE_BUSY` informa o número do processo; não apague a trava nem encerre o processo. Depois de confirmar que ele não é do Letra, use `--interrupted-pid <pid>`.

Outras recusas, todas sem alterar arquivos:

- `SOURCE_CHANGED`: um arquivo da pasta de dados foi criado, alterado ou removido durante a migração. Nada é instalado, e o que foi gravado fica onde o escritor o deixou. Rode de novo quando nada estiver gravando.
- Operação do workspace pendente: uma operação que o board ou um agente confirmou e não terminou de gravar (`runtime/workspace-transaction.json`) é concluída antes de a migração começar, para entrar no banco e no backup. Se concluí-la falhar, a migração recusa com `WORKSPACE_TRANSACTION_PENDING`.
- `LEGACY_STATE_AT_ROOT`: o `letra.db` tem a marca da migração, mas arquivos de estado da 0.15 voltaram para a pasta de dados. Seriam dois estados graváveis; peça ajuda antes de apagar ou mover qualquer arquivo.
- `DATABASE_INCONCLUSIVE`: o `letra.db` está ausente ou vazio, mas existe `letra.db-wal`, `letra.db-shm` ou `letra.db-journal` ao lado dele. Esses arquivos podem guardar dados do banco; preserve tudo e peça ajuda.

O relatório e a auditoria indicam o backup pelo nome da pasta (`migration-backup-<id>`), dentro da pasta de dados, sem o caminho absoluto da máquina.

Para projetos novos, use `letra init` e registre os repositórios com `letra folder add <pasta> --workspace <nome>`. Layouts anteriores que ainda não tenham um workspace nomeado não estão cobertos por esta migração.

### O que mudou

- ITEM-136: `workspace.json` lista pastas e repositórios. Novo comando `letra folder add`.
- ITEM-137: a sessão entra pelo workspace. Novo comando `letra open`. O `.mcp.json` recebe `--workspace`, e o MCP seleciona o workspace.
- ITEM-138: só `letra init` cria workspace. Deixam de ser resolvidos o `workflow.json` na pasta, o `.letra-link`, o manifesto e o `.letra/` local. `~/.letra` passa a conter só `workspaces/`.
- ITEM-139: gravar fora do workspace e das pastas registradas é recusado com `WRITE_OUTSIDE_WORKSPACE`. A limpeza do `.vscode/mcp.json` só acontece depois que o `.mcp.json` foi gravado e verificado.
- ITEM-140: interface de armazenamento do estado. Novos comandos `letra inspect` e `letra export`.
- ITEM-141: estado em `~/.letra/workspaces/<ws>/letra.db`, com `node:sqlite`. O claim é transacional. Node 22.13 ou superior é necessário. Abaixo disso, a CLI para na partida com uma mensagem clara.
- ITEM-154: `letra workspace migrate-state` migra o estado da 0.15 para o `letra.db`, com simulação, backup conferido, recuperação de interrupções e as recusas descritas acima.

### O que saiu

- `init --local`.
- `.letra-link`.
- `sync --mirror` e `sync --backup`.
- Arquivos de estado: `workflow.json`, `runs.json`, `session-log.json`, `workflow.v*.json` e `backups/`.
