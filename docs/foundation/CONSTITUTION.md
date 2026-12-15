# Constituição do Letra

**Version:** 1.0.0
**Estado:** vigente desde 15/12/2026
**Aprovação:** responsável humano do produto. As oito cláusulas (escolha C de cada uma) foram aprovadas em conversa; a redação de CON-001 a CON-004, reconstruída a partir do registro resumido, foi validada pelo responsável em 15/12/2026.
**Origem:** Letra Foundation & Proof of Value Kit v1.0.

Este arquivo é a fonte normativa única do desenvolvimento do Letra. Hierarquia, exceções e regra de espelho: [README](README.md). Alterações seguem CON-008.09: proposta formal, avaliação, aprovação humana e nova versão; versões anteriores ficam recuperáveis pelo histórico do git e pela tag `constitution-v<versão>`.

## CON-001 — Identidade

Plataforma local-first de orquestração e governança de trabalho agêntico, inicialmente especializada em SDLC. O núcleo é extensível e independente de fornecedores, executores e processos específicos. Não substitui IDEs ou agentes; expansão além do SDLC não é prioridade do MVP.

## CON-002 — Independência

Separar processo, governança, orquestração, execução e integração. A configuração operacional conecta essas camadas.

- **CON-002.01** — Núcleo sem dependência direta de fornecedor.
- **CON-002.02** — Workflows referenciam papéis e capacidades, não executores concretos.
- **CON-002.03** — Integrações isoladas por contratos e adaptadores.
- **CON-002.04** — Substituição de executor compatível sem redesenho do workflow.
- **CON-002.05** — Políticas de projeto separadas do núcleo.
- **CON-002.06** — Núcleo sem dependência estrutural de domínio de negócio.
- **CON-002.07** — Agnosticismo não justifica abstrações prematuras.

## CON-003 — Governança humana

Autonomia governada por políticas configuráveis e gates proporcionais ao risco.

- **CON-003.01** — Humanos autorizados têm autoridade final sobre políticas.
- **CON-003.02** — Limites de autonomia explícitos.
- **CON-003.03** — Proibida autoelevação de privilégios.
- **CON-003.04** — Proibido contornar gates obrigatórios.
- **CON-003.05** — Aprovações vinculadas a versões de artefatos.
- **CON-003.06** — Mudanças materiais invalidam aprovações afetadas conforme política.
- **CON-003.07** — Humanos autorizados podem interromper, rejeitar, redirecionar ou cancelar.
- **CON-003.08** — Decisões de governança rastreáveis e auditáveis.
- **CON-003.09** — Controles proporcionais ao risco e natureza do trabalho.
- **CON-003.10** — Ausência de autorização necessária não implica permissão.

## CON-004 — Contratos de trabalho

Contratos explícitos e verificáveis, proporcionais à complexidade e ao risco; independência de formatos.

- **CON-004.01** — Intenção explícita e conclusão verificável.
- **CON-004.02** — Formalidade proporcional.
- **CON-004.03** — Núcleo independente do formato de especificação.
- **CON-004.04** — Artefatos identificáveis e versionáveis.
- **CON-004.05** — Agentes respeitam o contrato autorizado vigente.
- **CON-004.06** — Mudanças materiais de escopo explícitas, versionadas e governadas.
- **CON-004.07** — Agentes não alteram silenciosamente critérios de aceitação.
- **CON-004.08** — Transferências preservam contexto necessário.
- **CON-004.09** — Conclusão sustentada por evidências verificáveis.
- **CON-004.10** — Histórico de especificações, decisões e mudanças recuperável.
- **CON-004.11** — Implementação isolada não comprova conclusão.

## CON-005 — Rastreabilidade e inteligência operacional

Evidências estruturadas sustentam observabilidade, auditoria, análise e otimização governada.

- **CON-005.01** — Toda ação material deve possuir uma identidade responsável rastreável.
- **CON-005.02** — Transições, decisões, aprovações e rejeições relevantes devem produzir evidências estruturadas.
- **CON-005.03** — As evidências devem permitir correlacionar tarefas, execuções, agentes e artefatos.
- **CON-005.04** — O histórico de decisões deve ser preservado contra alterações silenciosas ou não autorizadas.
- **CON-005.05** — A auditoria deve permitir reconstruir o ciclo de vida de uma entrega.
- **CON-005.06** — Indicadores devem ser fundamentados em dados observados, distinguindo fatos, estimativas e inferências.
- **CON-005.07** — O Letra deve permitir avaliar resultados, qualidade, eficiência e custos quando existirem dados suficientes.
- **CON-005.08** — Recomendações de melhoria devem apresentar suas evidências e justificativas.
- **CON-005.09** — Otimizações não podem contornar políticas de governança.
- **CON-005.10** — A coleta de evidências deve respeitar privacidade, segurança e soberania dos dados.
- **CON-005.11** — A ausência de evidência deve ser explicitada, nunca substituída por informações fabricadas.
- **CON-005.12** — A observabilidade deve ser independente dos fornecedores e executores, preservando contratos comuns de eventos e métricas.

## CON-006 — Local-first e soberania

Local-first não significa local-only. Extensões distribuídas são opcionais e autorizadas.

- **CON-006.01** — O núcleo do Letra não deve depender obrigatoriamente de um serviço centralizado do próprio produto.
- **CON-006.02** — O usuário deve poder operar o Letra em infraestrutura sob seu controle.
- **CON-006.03** — Os dados operacionais devem permanecer acessíveis aos seus responsáveis autorizados.
- **CON-006.04** — A transferência de dados para serviços externos deve ser transparente e autorizada conforme as políticas aplicáveis.
- **CON-006.05** — Telemetria externa do produto deve ser opcional e controlável.
- **CON-006.06** — Os dados essenciais devem possuir mecanismos de exportação e recuperação.
- **CON-006.07** — A arquitetura deve evitar dependência desnecessária de fornecedores de armazenamento.
- **CON-006.08** — Credenciais e informações sensíveis devem ser protegidas e isoladas dos registros operacionais.
- **CON-006.09** — As políticas de retenção e descarte devem respeitar requisitos de segurança e auditoria.
- **CON-006.10** — Recursos remotos e distribuídos devem preservar as mesmas garantias de governança aplicáveis ao ambiente local.
- **CON-006.11** — A evolução para serviços gerenciados não deve eliminar a autonomia da modalidade local ou self-hosted.
- **CON-006.12** — A indisponibilidade de serviços opcionais não deve comprometer operações locais que não dependam deles.

## CON-007 — Simplicidade e evolução

Menor solução completa, verificável e orientada por valor.

- **CON-007.01** — A evolução do Letra deve ser orientada por problemas reais e resultados verificáveis.
- **CON-007.02** — Deve-se priorizar a menor solução completa que preserve os princípios constitucionais.
- **CON-007.03** — Abstrações e extensões devem possuir justificativa técnica ou operacional demonstrável.
- **CON-007.04** — A complexidade interna não deve ser transferida desnecessariamente ao usuário.
- **CON-007.05** — A experiência inicial deve favorecer descoberta, compreensão e utilização progressiva.
- **CON-007.06** — Novas funcionalidades devem possuir critérios de sucesso verificáveis.
- **CON-007.07** — Refatorações relevantes devem apresentar motivação, impacto e benefício esperado.
- **CON-007.08** — A evolução deve ocorrer por incrementos pequenos, testáveis e preferencialmente reversíveis.
- **CON-007.09** — Dívidas técnicas assumidas conscientemente devem ser identificadas e rastreáveis.
- **CON-007.10** — A urgência de uma entrega não autoriza violações silenciosas da Constituição.
- **CON-007.11** — Decisões de priorização devem considerar o estágio de maturidade do produto.
- **CON-007.12** — Funcionalidades futuras não devem comprometer a entrega dos objetivos estratégicos atuais.

## CON-008 — Autoridade e exceções

Constituição normativa com exceções governadas, sem precedente automático.

- **CON-008.01** — A Constituição é a referência normativa fundamental do desenvolvimento do Letra.
- **CON-008.02** — Agentes e colaboradores devem consultar a versão vigente antes de decisões relevantes.
- **CON-008.03** — Especificações, ADRs e implementações devem respeitar os princípios constitucionais.
- **CON-008.04** — Conflitos constitucionais devem ser explicitados antes da execução da decisão conflitante.
- **CON-008.05** — Agentes não possuem autoridade para alterar a Constituição autonomamente.
- **CON-008.06** — Exceções exigem aprovação humana explícita e rastreável.
- **CON-008.07** — Exceções devem possuir justificativa, escopo, riscos e condições de encerramento.
- **CON-008.08** — Uma exceção não constitui precedente automático para novas exceções.
- **CON-008.09** — Alterações constitucionais devem ser formalmente propostas, avaliadas, aprovadas e versionadas.
- **CON-008.10** — Versões anteriores da Constituição devem permanecer recuperáveis.
- **CON-008.11** — A conformidade deve integrar os critérios de conclusão das atividades relevantes.
- **CON-008.12** — Verificações automatizadas devem ser utilizadas progressivamente quando tecnicamente viáveis.
- **CON-008.13** — A ausência de uma verificação automatizada não elimina a obrigação de conformidade.
- **CON-008.14** — Violações identificadas devem ser registradas, avaliadas e tratadas proporcionalmente ao risco.

## Histórico de versões

| Versão | Data | Mudança | Aprovação |
|---|---|---|---|
| 1.0.0 | 15/12/2026 | Consolidação das oito cláusulas CON-001 a CON-008 | Responsável humano do produto |
