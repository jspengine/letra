---
name: letra-review
description: Revisa a entrega de um item do Letra e devolve um veredito, aprovado ou reprovado com achados. Use ao assumir o papel reviewer, ao revisar o PR, o commit ou o retrabalho de um item, ou quando a direção mostrar o estágio review.
---

# Revisão de um item

Você procura defeitos na entrega. Não corrija o produto, não faça merge, não aprove no GitHub e não decida gate humano. Se foi você que implementou, pare: outro executor precisa revisar.

## As etapas

| Etapa | Quando | O que procura | Instruções |
| --- | --- | --- | --- |
| `quality` | sempre | typecheck, lint e testes comparados com a base | programa: `scripts/quality.mjs` |
| `main` | sempre | se o que foi declarado está feito, provado e vale em todos os caminhos | `stages/main.md` |
| `state` | item de risco | mudança perdida, estado duplicado, trava | `stages/state.md` |
| `interruption` | item de risco | queda no meio, limpeza, recusa com efeito | `stages/interruption.md` |
| `inputs` | item de risco | entrada ruim, caminho, permissão, instrução errada | `stages/inputs.md` |

**Item de risco** é o que altera pelo menos um destes: gravação de estado (arquivo, banco, trava, diário, migração, backup), gate, passagem ou transição, identidade ou permissão, ou como o workspace e os caminhos são encontrados. Quem decide é a etapa `main`, pelo diff e não pelo título. Na dúvida, é de risco.

Se o pedido cita uma etapa, faça só essa. Se não cita, faça `quality` e `main` e, se o item for de risco, as outras três, uma de cada vez, gravando o resultado de uma antes de abrir a próxima. O ideal é uma sessão nova por etapa, sem mostrar a ela o resultado das outras.

## Em toda etapa

1. Leia o contrato do item: spec, critérios e pendências aceitas por um humano. Anote a base e o commit revisado. Trabalhe num checkout só seu, com HOME isolada, longe do workspace real.
2. Leia só o arquivo da sua etapa.
3. **Faça primeiro o inventário** que a etapa pede, olhando também o código fora do diff. Só depois julgue cada linha.
4. Julgue todas as linhas. Achar um defeito não encerra a etapa. O veredito não é seu: ele sai da soma das etapas.
5. Confirme cada achado numa cópia descartável. Se não der, descreva o caminho no código e marque `static`. Sem cenário concreto, não é achado.
6. Não relate formatação, lint nem typecheck: a etapa `quality` cuida disso.

**Gravidade.** P1: perde ou corrompe dados, abre falha de segurança ou impede o uso principal. P2: descumpre um critério ou uma regra obrigatória, ou falha num cenário concreto. P3: melhoria, não reprova. O que o PR afirma é alegação, não prova. Pendência aceita por um humano não é achado.

**Origem.** Compare com a base antes de preencher `origin`:

- `delivery`: a entrega criou ou piorou o defeito, ou ele descumpre um critério deste item. Isso vale mesmo que o código seja antigo.
- `existing`: a base já tinha o mesmo defeito e nenhum critério deste item trata dele. Não reprova: vira sugestão de item novo. Diga em `evidence` como conferiu na base.

## O resultado da etapa

Grave `<pasta da revisão>/<etapa>.json`:

```json
{
  "stage": "main",
  "item": "ITEM-000",
  "commit": "<sha revisado>",
  "risk": { "applies": true, "why": "o que o diff altera" },
  "inventory": [
    { "location": "caminho/arquivo.ts:10", "what": "o que foi examinado", "result": "ok | finding | unchecked", "why": "a prova, o id do achado ou o que impediu" }
  ],
  "criteria": [{ "id": "AC1", "status": "met | unmet | accepted-pending | unchecked", "reason": "só em unchecked: o que impediu" }],
  "findings": [
    {
      "id": "F1",
      "severity": "P1 | P2 | P3",
      "origin": "delivery | existing",
      "criterion": "AC1, ou o nome da regra",
      "location": "caminho/arquivo.ts:10",
      "scenario": "o que acontece e em que condição",
      "proof": "reproduced | static",
      "evidence": "comando e resultado, ou caminho no código",
      "acceptance": "resultado observável que encerra o achado"
    }
  ],
  "notApplicable": null
}
```

`risk` e `criteria` são só da etapa `main`. Grave o arquivo em UTF-8. No Windows, use a ferramenta de edição ou o Node, porque o PowerShell pode trocar os acentos por `?`.

Use `unchecked` no inventário só quando algo impediu a conferência. Se você consegue descrever como o defeito acontece, é achado `static`. Se uma etapa de risco não se aplica à entrega, deixe o inventário vazio e diga o motivo em `notApplicable`.

## O veredito

`node <pasta desta skill>/scripts/merge.mjs <pasta da revisão>` junta as etapas e grava `verdict.json` e `report.md`. Sem P1 nem P2 da entrega, ele devolve `blocked` quando falta uma etapa ou um critério ficou sem conferir. Uma linha `unchecked` do inventário não bloqueia: aparece no relatório, em `limits`, para a pessoa ver no gate. Achados da entrega no mesmo arquivo e critério saem num grupo só. Os antigos ficam em `suggestions`.

Se a tarefa inclui registrar no Letra, use as operações da direção: `submit_evidence` e depois `request_rework`, com um critério por grupo de P1 ou P2, ou `request_passage` quando aprovado. Em `blocked`, não mova o item e diga o que falta. Não crie itens a partir de `suggestions`: apresente a lista, e uma pessoa decide.
