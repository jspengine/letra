# Changelog

## 0.16.0

**Quebra de compatibilidade.** Não há migração. Workspaces e dados de versões anteriores não são lidos por esta versão.

### Como atualizar

1. Atualize o Node para 22.13 ou superior.
2. Apague a raiz antiga de `~/.letra`. Tudo o que não for `workspaces/` criado pela versão nova deve sair. Na prática, apague `~/.letra` inteira:

   ```bash
   rm -rf ~/.letra
   ```

3. Rode `letra init`:

   ```bash
   letra init
   ```

4. Rode `letra folder add` para cada repositório:

   ```bash
   letra folder add <pasta>
   ```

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
