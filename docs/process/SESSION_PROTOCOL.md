# Protocolo de sessão

**Subordinado a:** [Constituição](../foundation/CONSTITUTION.md). Vale para qualquer agente, em qualquer ferramenta.

1. **Confirmar o contexto.** Workspace, projeto, tarefa, identidade, versão da Constituição e contrato vigente. No Letra: `get_direction` (ou `letra direction --json`) dá a tarefa, a revisão e as referências; a versão da Constituição está em `governanceReferences[].version`. Sem Constituição, ou com versão `unknown`, informe e não faça mudança material.
2. **Ler as instruções locais.** Interfaces públicas e instruções da ferramenta. Carregue só as referências que a direção lista e confira o SHA-256. Registre capacidades e limites.
3. **Planejar.** Cite os IDs constitucionais aplicáveis e os critérios de aceitação da spec.
4. **Solicitar os gates previstos.** Não presuma autorização. Uma recusa com `humanRequired: true` para a sessão até o humano decidir.
5. **Executar só o escopo aprovado.** Registre artefatos, versões e evidências pelas operações do Letra (MCP; a CLI é só o fallback), nunca editando arquivos de estado.
6. **Em rejeição,** preserve o histórico, identifique as mudanças e revalide as aprovações afetadas.
7. **Revisar** conformidade ([checklist](COMPLIANCE_CHECKLIST.md)), testes, custos disponíveis e riscos. Entregue referências verificáveis. Antes de concluir, reconsulte a direção com `since`.
8. **Se bloqueado,** registre causa, impacto e próxima decisão humana. Não simule sucesso.
