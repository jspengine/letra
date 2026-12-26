# Release da CLI

**Subordinado a:** [Constituição](../foundation/CONSTITUTION.md). Descreve como publicar `@letra-ai/cli`.

A publicação no npm é feita pelo workflow [`publish.yml`](../../.github/workflows/publish.yml), disparado por uma tag `v*`. Ele recusa a tag cujo commit não está na `main` ou cuja versão difere de `packages/cli/package.json`. Não publique da máquina local.

1. Crie uma branch `chore/release-<versão>` a partir da `main` atualizada, num worktree próprio.
2. Atualize a versão em `packages/cli/package.json` e no `package-lock.json`, e escreva a seção da versão em `packages/cli/CHANGELOG.md`.
3. Rode `npm run typecheck`, `npm test` e `npm run test:package`.
4. Abra o PR para a `main`. O merge é decisão humana.
5. Depois do merge, a pessoa responsável cria a tag `v<versão>` no commit da `main` e a envia. É esse envio que publica.
6. Confirme a versão no npm. Se o workflow falhar, confira se a versão já foi publicada antes de tentar de novo.

Criar e enviar a tag publica o pacote e não pode ser desfeito. Um agente só faz isso com autorização humana explícita para aquela versão.
