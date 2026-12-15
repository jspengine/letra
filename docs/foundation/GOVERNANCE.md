# Governança

**Version:** 1.0.0
**Subordinada a:** [Constituição](CONSTITUTION.md), em especial CON-003 e CON-008.

## Hierarquia

Constituição > visão > políticas > ADRs > roadmap > especificações > planos > instruções de sessão. Conflitos devem ser escalados antes da execução.

## Autoridade

- Humanos autorizados aprovam políticas, contratos e exceções. Executores não se autoautorizam.
- Gates vinculam decisão, identidade e versão. Mudanças materiais exigem reavaliação conforme política.
- No Letra, o gate é aplicado pelo harness: aprovações humanas passam pelas operações do Letra, nunca por edição de arquivo.

## Níveis conceituais de autonomia

A0 consultiva, A1 assistida, A2 delegada, A3 supervisionada, A4 condicional integral. São conceitos de governança; não presuma que o produto já os suporte.

## Exceções

1. Identificar o conflito com a cláusula (ID CON-…).
2. Avaliar alternativas.
3. Registrar a solicitação com o [modelo de exceção](../templates/EXCEPTION_TEMPLATE.md) em [exceptions/](exceptions/README.md).
4. Obter aprovação humana explícita.
5. Executar dentro do escopo aprovado.
6. Revisar e encerrar.

Uma exceção não afasta obrigações legais nem controles fora da autoridade do projeto. A expiração não concede renovação automática, e uma exceção não é precedente para outra (CON-008.08). Proteja segredos e minimize os dados coletados.
