# Avaliação de qualidade de workflow
Para cada critério registrar PASS/PARTIAL/FAIL/UNKNOWN, evidência, impacto, camada responsável e recomendação mínima.
| ID | Critério | Verificação |
|---|---|---|
| W01 | Independência | Trocar executor compatível sem redesenho |
| W02 | Separação | Processo, política, runtime, integração e estado distintos |
| W03 | Grafo | Estados alcançáveis, saídas, ausência de dead ends indevidos |
| W04 | Gates | Autorização obrigatória e vinculada à versão |
| W05 | Retrabalho | Rejeição, retorno e invalidação de aprovações afetadas |
| W06 | Contratos | Entradas, saídas, critérios e handoffs explícitos |
| W07 | Contexto | Retomada preserva informação necessária |
| W08 | Auditoria | Correlacionar identidade, tarefa, versão, evento e decisão |
| W09 | Portabilidade | Sem dependência estrutural de modelo, SCM, linguagem, framework, SO ou pessoa |
| W10 | Operabilidade | Bloqueio, cancelamento, recuperação e custo observáveis |
| W11 | Simplicidade | Estágios e controles proporcionais ao risco |
| W12 | Segurança | Sem bypass, autoelevação ou exposição de segredos |
Classificar lacuna como configuração, DSL, runtime, integração ou evidência insuficiente. Não confundir ausência de evidência com falha comprovada.

Referência: [Constituição](../foundation/CONSTITUTION.md). Usado na avaliação de workflow (prompt 03 do kit de fundação).
