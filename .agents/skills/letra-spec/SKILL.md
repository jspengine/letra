---
name: letra-spec
description: Escreve ou revisa a spec e os critérios de aceitação de um item do Letra. Use no estágio de design, antes de pedir a aprovação da spec.
---

# Spec de um item do Letra

O resultado é uma spec que outro agente implementa sem perguntar nada e que um revisor confere sem interpretar.

## Antes de escrever

1. Consulte a direção do item. Ela traz o estágio, a spec vigente e as referências.
2. Leia `docs/process/LESSONS.md` e separe as lições que se parecem com este item.
3. Leia o código que o item toca. Cite arquivo e função para cada afirmação sobre o comportamento atual. O que não foi conferido entra como dúvida, não como fato.
4. Procure ADRs em `docs/decisions/` sobre o assunto. Uma spec não contradiz um ADR aceito; se precisar, pare e leve ao humano.

## Conteúdo

Use `docs/templates/SPECIFICATION_TEMPLATE.md`. Além dele:

- **Onde a regra mora.** Obrigatória quando a spec cria ou muda uma regra. Diga a chave na DSL do fluxo, o que a publicação valida, o que acontece sem a chave, e inclua um AC com um fluxo que não seja de software. O motor não conhece nomes de estágio nem etapas de desenvolvimento.
- **Falhas previstas.** Para cada escrita, comando externo ou passo que pode parar no meio, responda:
  - o que fica no disco se o processo morrer antes, durante e depois do passo;
  - quem mais pode gravar ao mesmo tempo;
  - como a pessoa retoma, e se o comando que a mensagem recomenda funciona nesse estado;
  - o que é apagado, e como se sabe que é nosso.
- **Fora de escopo.** Liste o que um revisor poderia cobrar e não entra, com o item que cobre cada ponto, se houver.

## Critérios de aceitação

- Um comportamento por AC, com a condição e o resultado observável.
- Escreva como será provado. "Funciona corretamente" não é um critério.
- Toda recusa tem um AC que confere que nada mudou no estado.
- O último AC é o de qualidade: testes, typecheck e CI verdes, sem erros novos do Biome.
- Prefira a menor mudança completa. Se passar de cerca de dez ACs, proponha dividir o item.

## Ao terminar

Rode a validação do Letra, registre a evidência e siga o próximo passo da direção. A aprovação da spec é humana: apresente em poucas linhas o que ela muda, o que fica de fora e as decisões em aberto, cada uma com a sua recomendação.
