# Aceite do Letra no GitHub (ITEM-164)

Um PR só entra no `main` quando o humano aprovou no Letra o item do PR, para o commit
exato do PR, ou dispensou o PR com um motivo. O GitHub confere isso pela assinatura do
humano, e não por um status que qualquer processo com o token dele consegue marcar.

## Como funciona

1. O PR diz de que item é: uma linha `Letra: ITEM-<n>` no corpo, ou `item-<n>` no nome
   da branch (`feat/item-164-...`).
2. O humano aprova o item no board do Letra (o gate que leva o item à zona final).
3. No terminal dele, fora de qualquer agente, o humano roda:

   ```
   letra pr accept <número do PR>
   ```

   Rode na pasta do repositório, registrada no workspace do Letra, ou passe o
   repositório: `letra pr accept <número> --repo <dono>/<repo>` (com `LETRA_WORKSPACE`
   apontando o workspace, se a pasta atual não for dele).

   O Letra confere que a aprovação está registrada, assina com a chave do workspace a
   prova `{ repo, pr, headSha, item, ator, data }` e a publica como comentário no PR,
   com o `gh` do humano. A emissão fica no log do Letra.
4. A Action `Letra aceite` (status `letra-aceite`) confere a assinatura com as chaves de
   `.github/letra-aceite/chaves/` do `main` e fica verde só se a prova for deste PR, do
   commit atual e do item do PR.

Um push novo depois da aprovação deixa o status vermelho: a prova é do commit anterior.
Aprove de novo no Letra, se for o caso, e rode `letra pr accept` outra vez.

### PR sem item (release, docs)

```
letra pr waive <número do PR> --reason "release 0.16.2"
```

Pede confirmação (digite `DISPENSAR`), assina uma dispensa com o motivo e a registra no
log do Letra. Sem motivo, ou fora de um terminal interativo, recusa.

### Recusas

- Dentro de um agente (Claude Code, Codex, Cursor), os dois comandos recusam com
  `HUMAN_REQUIRED` antes de assinar.
- Item ainda não aprovado, ou concluído sem a decisão humana no log:
  `ACCEPTANCE_GATE_MISSING`, nada é publicado.

## Instalar no repositório (uma vez, pelo humano)

1. Mostre a chave pública do workspace, numa pasta do workspace:

   ```
   letra pr key
   ```

   A saída traz `keyId` e `publicKeyPem`.
2. Grave `publicKeyPem` em `.github/letra-aceite/chaves/<keyId>.pub` e integre por um PR.
   O verificador só confia num arquivo cujo nome é o id da própria chave. Só a chave
   pública vai para o repositório; a privada fica no workspace.
3. Com a chave e a Action já no `main`, ligue a proteção:
   **Settings → Branches → regra do `main`** (ou um ruleset):
   - marque **Require status checks to pass before merging**;
   - adicione o check `letra-aceite`;
   - em **Source** (ou "expected source"), escolha **GitHub Actions**, não "any source";
   - marque **Do not allow bypassing the above settings**, para valer também para
     administradores.

   Pelo `gh`, o equivalente é:

   ```
   gh api -X PUT repos/<dono>/<repo>/branches/main/protection/required_status_checks \
     -f strict=false -F 'checks[][context]=letra-aceite' -F 'checks[][app_id]=15368'
   ```

   (`15368` é o id do app GitHub Actions.)

### Por que um status marcado pela API não vale

Qualquer processo com o token do humano, um agente inclusive, consegue marcar um status
`letra-aceite` verde pela API (`POST /repos/.../statuses/<sha>`). Esse status vem do
token de uma pessoa, não do app GitHub Actions. Com a fonte da regra fixada em GitHub
Actions, ele não satisfaz a proteção, e o merge continua bloqueado. O único status que
conta é o da Action, que só fica verde com uma prova assinada válida.

## Segurança da Action

- Roda com `pull_request_target`: usa o arquivo da Action e o verificador como estão no
  `main`. Um PR não consegue trocar o verificador nem acrescentar uma chave para se
  aprovar.
- Nunca baixa o código do PR. Lê o PR e os comentários pela API.
- Comentários podem ser escritos e editados por qualquer pessoa com acesso ao PR; o
  verificador confia só na assinatura, nunca em quem comentou.

## Limites aceitos

- Outro processo do mesmo usuário do sistema consegue ler a chave privada do workspace.
  É o mesmo risco aceito no ITEM-154, tratado pela identidade forte (ITEM-150/151).
- A prova é emitida por um comando explícito. Emiti-la automaticamente ao aprovar no
  board pode vir com o ITEM-159.
