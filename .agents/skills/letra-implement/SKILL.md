---
name: letra-implement
description: Implementa um item do Letra com spec aprovada, ou corrige os achados de uma revisão reprovada. Use no estágio de código.
---

# Implementação de um item do Letra

## Antes de escrever

1. Consulte a direção. Confirme que a spec está aprovada e que o claim é seu. Sem isso, pare.
2. Leia a spec, os ACs e, em retrabalho, o relatório inteiro da revisão.
3. Leia em `docs/process/LESSONS.md` as lições que se parecem com o item.
4. Trabalhe num worktree próprio, em branch criada da `main` atualizada. Nunca use a pasta principal nem o worktree de outro agente.

## Ao implementar

- Comece pelo teste que falha pelo motivo certo. Em correção, ele reproduz o cenário do achado.
- Fique no escopo aprovado. Um defeito vizinho vira observação no resumo, não mudança no diff.
- Se a spec estiver errada ou incompleta, pare e devolva a dúvida. Não mude o critério para caber no código.
- Corrija a causa, não só o caso relatado. Procure os outros caminhos que chegam ao mesmo ponto: outra API, outro estado inicial, a retomada depois de uma queda.
- Nomes de código em inglês, conforme `docs/process/CODING_CONVENTIONS.md`.

## Antes de passar adiante

1. Rode `npm run typecheck`, `npm test` e o Biome nos arquivos alterados. Enquanto corrige, rode de novo só o que falhou.
2. Compare as falhas com a `main` antes de chamá-las de antigas. Diga quais são, com a prova.
3. Releia o diff como se fosse o revisor, AC por AC: qual linha atende e qual teste prova.
4. Confira que nenhum teste pula um passo que a pessoa teria de fazer, nem limpa algo que a mensagem do produto não manda limpar.
5. Faça o commit e registre a evidência com o comando, o código de saída e o commit testado. Não escreva que passou o que não rodou.

Entregue pela passagem que a direção indicar. Quem implementou não revisa, não aprova gate e não faz merge.

## Em retrabalho

Responda a cada achado: corrigido, com o teste que prova, ou contestado, com a evidência. Se a causa for um tipo de erro que pode se repetir, proponha uma lição em `docs/process/LESSONS.md` no mesmo PR.
