---
name: letra-conduct
description: Conduz um item do Letra da spec aprovada até o gate humano, implementando aqui e chamando o Codex para revisar e analisar a segurança. Use quando pedirem "conduza o ITEM-X".
---

# Conduzir um item até o gate humano

A pessoa aprova a spec no começo e decide o gate no fim. Entre os dois, você não pede confirmação de rotina: segue a direção do Letra, resolve o que falhar e só chama a pessoa nas paradas listadas abaixo.

Esta skill é do Claude Code. Você implementa; o Codex revisa e analisa a segurança, em processos separados e com a identidade dele.

## Limites que não mudam

- Não aprove gates, não faça merge, não envie tag e não use identidade humana.
- Não registre revisão, parecer ou evidência em nome do Codex. Se ele não conseguir registrar, é uma parada.
- Não use opções que desligam a sandbox ou as aprovações do Codex para contornar um erro.
- Não altere spec, AC, fluxo ou teste para fazer o item passar.

## 1. Preparar

1. Consulte a direção do item. Só continue se a spec estiver aprovada e o item estiver em código, ou voltando para ele.
2. Crie um worktree para o item, a partir da `main` atualizada ou da branch do item, se ela já existir. Não toque na pasta principal.
3. Confira que o Codex responde e que acessa o Letra com a identidade certa. Peça a ele só a leitura da direção do item e confira a resposta.

O ambiente do Claude Code passa para os processos filhos, e o Letra leria o Codex como `claude-code`. Por isso toda chamada declara quem ele é e repassa essa variável ao servidor MCP do Letra:

```bash
AI_AGENT=codex codex exec -C <worktree-de-leitura> --sandbox workspace-write \
  -c 'mcp_servers.letra.env_vars=["AI_AGENT"]' \
  -c 'mcp_servers.letra.tools.claim.approval_mode="approve"' \
  -c 'mcp_servers.letra.tools.submit_evidence.approval_mode="approve"' \
  -c 'mcp_servers.letra.tools.request_rework.approval_mode="approve"' \
  -c 'mcp_servers.letra.tools.request_passage.approval_mode="approve"' \
  -o <arquivo-de-resposta> - < <arquivo-de-pedido>
```

- No PowerShell, defina `$env:AI_AGENT = "codex"` só para essa chamada e restaure o valor anterior em seguida.
- Rode sempre dentro de um worktree do repositório. Fora dele vale a configuração global do Codex, que pode apontar para outra versão do Letra.
- Passe `--sandbox workspace-write` sempre, porque a configuração da pessoa pode ter outro padrão.
- Sem ninguém para responder, o Codex cancela a chamada que pediria aprovação. As linhas `approval_mode` liberam só essas quatro operações do Letra, só nessa chamada. Na segurança, acrescente `security_review`. Nunca libere o servidor inteiro nem uma operação de decisão de gate.
- Cada chamada é uma sessão nova para o Letra. No pedido, mande o Codex informar sempre o mesmo `executorId`, um por papel e item, como `codex:reviewer-ITEM-X`. Nunca use esse id para uma operação sua: o Letra confia no valor declarado, e isso apagaria a separação entre autor e revisor.

O código de saída 0 do Codex não prova que ele trabalhou: confira o relatório e a direção. No Windows, se os comandos dele falharem:

- **`approval request failed` em todo comando:** falta a configuração de sandbox do Windows. Passe `-c windows.sandbox="elevated"` e não use `--ignore-user-config`.
- **`dubious ownership` no git:** aponte `GIT_CONFIG_GLOBAL`, só nessa chamada, para um arquivo temporário com `safe.directory` do worktree. Não altere a configuração global da pessoa.
- **`npm` bloqueado no PowerShell:** use `npm.cmd`.

## 2. Implementar

Siga `.agents/skills/letra-implement/SKILL.md`. Rode typecheck, testes e Biome você mesmo e corrija até passar. Faça o commit, envie a branch e abra o PR como rascunho, se ainda não existir. Depois passe o item para revisão.

## 3. Revisar com o Codex

A revisão segue `.agents/skills/letra-review/SKILL.md`, uma etapa por sessão do Codex. O veredito sai de um programa, não da sua leitura.

1. Crie um worktree só para a revisão, no commit entregue, e instale as dependências. A pasta da revisão é `.tmp/review-<rodada>`, dentro dele: o git a ignora e a sandbox do Codex consegue gravar ali.
2. Rode você mesmo a etapa `quality`, na raiz desse worktree. É um programa e não emite opinião:

   ```bash
   node .agents/skills/letra-review/scripts/quality.mjs --base <base> --out <pasta-da-revisão> --item ITEM-X
   ```

3. Chame o Codex para a etapa `main`, que grava `main.json`.
4. Se `risk.applies` for `true` em `main.json`, chame uma sessão nova para cada uma destas etapas: `state`, `interruption` e `inputs`. Não diga a nenhuma o que as outras acharam.
5. Rode `node .agents/skills/letra-review/scripts/merge.mjs <pasta-da-revisão>`. Ele grava `verdict.json` e `report.md`.
6. Se o resultado for aprovado ou reprovado, chame o Codex uma última vez, como `reviewer`, para registrá-lo no Letra a partir de `report.md`. Confira na direção que ele foi registrado.

Em cada pedido de etapa, escreva só: item, papel `reviewer`, commit, base, nome da etapa, pasta da revisão e a ordem de seguir a skill. Não inclua a sua opinião sobre o código nem o que você espera que ele encontre. As etapas não escrevem no Letra, então chame-as sem as linhas `approval_mode`: elas são só para a chamada que registra.

O código de saída do `merge.mjs` decide o próximo passo:

- **0, aprovado:** siga para a segurança.
- **1, reprovado:** volte ao passo 2 com o `report.md` inteiro. No registro, o retrabalho leva um critério por `group`. A próxima rodada começa do zero, com sessões novas.
- **2, bloqueado:** leia `blockedReason`. Se uma etapa faltou ou gravou um arquivo inválido, repita só essa etapa, uma vez. Se continuar bloqueado, é uma parada. Bloqueio não conta como reprovação.

`suggestions` são defeitos que a base já tinha, e `limits` é o que não deu para conferir. Nenhum dos dois reprova. Guarde-os para mostrar no gate e não crie itens a partir deles.

## 4. Analisar a segurança com o Codex

Crie outra sessão, com o papel `security`, no mesmo commit, e mande seguir `.agents/skills/letra-security/SKILL.md`. Confira na direção que o parecer foi registrado. Se ele pedir retrabalho, volte ao passo 2.

## 5. Parar no gate

Com o parecer liberado, deixe o item no estágio de segurança. Não faça passagem para `human`: na CLI 0.16.1 ela pode mover o item sem a decisão. Confira na direção que o gate está aguardando e apresente:

- o que mudou, em duas ou três linhas, e o link do PR;
- as rodadas de revisão e o que cada uma corrigiu;
- `suggestions` e `limits` da última revisão, para a pessoa decidir se algo vira item;
- testes que falharam, foram pulados ou não rodaram;
- a decisão que falta e a sua recomendação.

## Paradas antes do gate

Pare e chame a pessoa quando:

- uma operação responder `humanRequired: true`;
- o item receber a **terceira reprovação**, somando revisão e segurança. Conte pelo histórico da direção, inclusive as anteriores a esta sessão;
- a spec estiver errada, incompleta ou contradisser um ADR;
- o mesmo erro de ambiente ou acesso se repetir depois de uma tentativa de correção;
- o próximo passo for irreversível ou estiver fora do item.

Diga o que aconteceu, o que já tentou e uma recomendação. Uma recusa com `humanRequired: false` não é parada: execute o `nextCommand`.
