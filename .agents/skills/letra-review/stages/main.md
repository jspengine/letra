# Etapa `main`

**Contrato primeiro.** Leia a spec e todos os critérios antes do código. Leia também `docs/process/LESSONS.md`, se existir.

**Inventário:** uma linha por critério, uma linha por lugar do código a que cada regra se aplica e uma linha por conflito resolvido no merge. Procure esses lugares no repositório inteiro, não só no diff.

Na entrega:

- O diff líquido é só o deste item? Sumiu algum comportamento sem aviso?
- O que foi declarado como feito está de fato feito e testado?
- O que foi declarado como pendente está descrito com honestidade? Falta alguma pendência que ninguém registrou?
- Em conflito resolvido, o resultado respeita a regra dos dois lados?
- No retrabalho, a correção cobre a regra inteira ou só o exemplo citado?

Em cada critério:

- Qual teste ou comando prova o critério? Ele falharia sem a mudança?
- A regra vale em todos os lugares do inventário: CLI, MCP, board e hooks?
- **Tente furar a regra.** Pegue um teste que a entrega já tem e troque um parâmetro por vez: destinatário, papel, estágio de destino, campo opcional ausente. Veja também cada condição que pula a checagem, como `if (gate && !outraCoisa)`, e chame a operação com ela.
- Há exceção, lista de permissões ou comentário do tipo "por enquanto"? Se a spec não autoriza e nenhum humano aceitou, é achado.

Preencha `criteria` com todos os critérios. Um critério sobre typecheck, lint e testes recebe `met` aqui: a etapa `quality` o corrige se algo falhar.

Preencha `risk`: diga se o item é de risco, pela lista do `SKILL.md`, e o que no diff mostra isso.
