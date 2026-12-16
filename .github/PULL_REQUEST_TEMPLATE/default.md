## OBJETIVO

<!-- Resumo direto do que esta PR entrega. Máximo 3 linhas. -->
<!-- Ex: Adiciona validação de conflitos entre specs no `letra validate`. -->

## GANHOS

<!-- Quais problemas resolve ou oportunidades que desbloqueia. -->
<!-- Ex: 
- Elimina falsos positivos em PRs com specs conflitantes
- Reduz drift detection de 3 etapas manuais para 1 comando
-->

## PARA O REVISOR

**Tipo de mudança:**
- [ ] feature
- [ ] fix
- [ ] refactor
- [ ] docs
- [ ] test
- [ ] chore

**Item e spec vinculados:** `ITEM-[n]`, `specs/[nome-da-spec]/spec.md` (no workspace do Letra)
<!-- Se não houver spec, apague esta linha. Toda feature nova deve ter spec. -->

**Checklist antes do merge:**
- [ ] `npm run lint` (zero erros)
- [ ] `npm run typecheck` (zero erros)
- [ ] `npm test` (verde)
- [ ] `letra validate` (verde)
- [ ] Nomes de arquivos, classes, métodos e propriedades em inglês ([convenções](../../docs/process/CODING_CONVENTIONS.md))
- [ ] Acceptance criteria da spec marcados como `[x]`
- [ ] PR aponta para a branch correta (`development` ou `main`)

**Como testar:**
<!-- Comando ou passo a passo para validar a funcionalidade. -->

## CONFORMIDADE CONSTITUCIONAL

<!-- Constituição vigente: docs/foundation/CONSTITUTION.md. Detalhes: docs/process/COMPLIANCE_CHECKLIST.md -->
<!-- Marque PASS, FAIL, N/A (com justificativa) ou UNKNOWN e indique a evidência. UNKNOWN não equivale a PASS; FAIL material não resolvido bloqueia o merge. -->

**Versão da Constituição consultada:** `1.0.0`

| Cláusula | Resultado | Evidência |
|---|---|---|
| CON-001 Identidade e escopo | | |
| CON-002 Independência e camadas | | |
| CON-003 Autorização, gates e versões | | |
| CON-004 Contrato vigente e aceitação verificável | | |
| CON-005 Identidade, histórico e evidências | | |
| CON-006 Autonomia local, dados e segredos | | |
| CON-007 Menor solução completa e testes | | |
| CON-008 Conflitos e exceções | | |

**Gates e decisões humanas:** <!-- quais, quem, sobre qual versão -->
**Exceções aprovadas:** <!-- EXC-… em docs/foundation/exceptions/, ou "nenhuma" -->
**Riscos e limitações:**
