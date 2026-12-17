# Changelog

## 0.16.0

**Quebra de compatibilidade.** O estado operacional passa de arquivos para SQLite. O comando de migração preserva o histórico da 0.15; não apague `~/.letra`.

### Como atualizar

1. Atualize o Node para 22.13 ou superior.
2. Encerre os agentes e servidores antigos. Não pode haver claim vigente nem Run com lease ativo.
3. No workspace existente, confira a simulação:

   ```bash
   letra --workspace <nome> workspace migrate-state
   ```

4. Em um terminal humano, aplique:

   ```bash
   letra --workspace <nome> workspace migrate-state --apply
   ```

A aplicação cria um backup integral com manifesto SHA-256, grava e confere um banco temporário e só então instala `letra.db`. Os arquivos antigos de estado ficam intactos em `legacy-0.15/`. Specs, versões publicadas e `workspace.json` permanecem no lugar. Um banco existente com estado ou uma versão publicada com `contentHash` divergente recusam a migração; restaure a versão íntegra pelo procedimento autorizado antes de tentar novamente. Rodar novamente informa “já migrado”.

Se a migração for interrompida (queda de energia, processo encerrado), rode `migrate-state --apply` de novo. Um diário em `migration-journal.json` registra a fase em que ela parou. Se o banco já estava instalado, a nova execução só conclui. Caso contrário, devolve os arquivos de `legacy-0.15/` ao lugar, apaga o banco temporário e o backup parcial, confere tudo com o manifesto tirado antes do início e então migra de novo. Quando não é seguro recuperar sozinha, ela recusa com `MIGRATION_INTERRUPTED` e indica o procedimento manual a partir do backup. O relatório e a auditoria indicam o backup pelo nome da pasta (`migration-backup-<id>`), dentro da pasta de dados, sem o caminho absoluto da máquina.

Para projetos novos, use `letra init` e registre os repositórios com `letra folder add <pasta>`. Layouts anteriores que ainda não tenham um workspace nomeado não estão cobertos por esta migração.

### O que mudou

- ITEM-136: `workspace.json` lista pastas e repositórios. Novo comando `letra folder add`.
- ITEM-137: a sessão entra pelo workspace. Novo comando `letra open`. O `.mcp.json` recebe `--workspace`, e o MCP seleciona o workspace.
- ITEM-138: só `letra init` cria workspace. Deixam de ser resolvidos o `workflow.json` na pasta, o `.letra-link`, o manifesto e o `.letra/` local. `~/.letra` passa a conter só `workspaces/`.
- ITEM-139: gravar fora do workspace e das pastas registradas é recusado com `WRITE_OUTSIDE_WORKSPACE`. A limpeza do `.vscode/mcp.json` só acontece depois que o `.mcp.json` foi gravado e verificado.
- ITEM-140: interface de armazenamento do estado. Novos comandos `letra inspect` e `letra export`.
- ITEM-141: estado em `~/.letra/workspaces/<ws>/letra.db`, com `node:sqlite`. O claim é transacional. Node 22.13 ou superior é necessário. Abaixo disso, a CLI para na partida com uma mensagem clara.

### O que saiu

- `init --local`.
- `.letra-link`.
- `sync --mirror` e `sync --backup`.
- Arquivos de estado: `workflow.json`, `runs.json`, `session-log.json`, `workflow.v*.json` e `backups/`.
