# Visão: camada organizacional do Letra

> Status: visão registrada em 2026-11-28, a partir da conversa sobre o caderno de conceito do Letra. Não faz parte do escopo do MVP (M0 e M1).

## Onde o Letra quer chegar

O Letra é a camada de governança acima das ferramentas agênticas (Claude Code, Codex, Cursor, Copilot e outras). O objetivo de longo prazo é ter todos os processos da empresa que a IA consegue resolver mapeados e operando, nas camadas estratégica, tática e operacional, com agentes e humanos trabalhando juntos.

Exemplos de processos:

1. Uma empresa que automatiza sua linha de produção de software (o SDLC, primeiro fluxo do MVP).
2. Uma empresa de vendas que automatiza a captação de leads e as vendas.
3. Uma escola que automatiza matrícula e rematrícula.

## As três camadas

- **Estratégica:** diretrizes e objetivos mensuráveis da empresa.
- **Tática:** os workflows que servem a esses objetivos, cada um com seus indicadores.
- **Operacional:** as execuções, com perfis (IA ou humanos) atuando em cada etapa.

Cada execução operacional deve ter um caminho rastreável até um objetivo estratégico.

## Ciclo de melhoria

Definir perfil → alocar na etapa → executar → medir → aprender → ajustar → rodar de novo (PDCA aplicado a times híbridos).

- A alocação deve usar desempenho medido nas execuções, não só capacidade declarada.
- Sem avaliação objetiva por etapa, o ciclo não aprende. No SDLC isso é mais fácil (testes, review, retrabalho), por isso ele é o primeiro fluxo.

## Desdobramento de diretrizes (Hoshin Kanri)

A demanda nasce do encontro de dois fluxos:

- **De cima para baixo:** a estratégia diz para onde a empresa vai.
- **De baixo para cima:** vendas e suporte trazem o que o cliente precisa.

Cadeia: Diretriz → Objetivo mensurável → Oportunidade (dor real com evidência) → Iniciativa → Demanda executável (spec) → Execução → Resultado medido, que volta ao objetivo.

### Políticas

Regras declaradas como dados, que o Letra aplica e audita:

- direitos de decisão (quem cria oportunidade, quem aprova iniciativa, quem prioriza);
- critérios de entrada no backlog (vínculo com objetivo e evidência mínima);
- capacidade de cada time por objetivo;
- pontos humanos obrigatórios (a IA sugere, a pessoa decide).

O Letra alimenta os boards dos times (não substitui Jira ou Linear) e garante o rastro da diretriz ao card e do card ao resultado.

### Contra a burocracia

O desdobramento precisa aceitar trabalho que não vem da estratégia (bugs, débito técnico, operação), com cota de capacidade própria. A complexidade fica na configuração, feita pela consultoria; o uso precisa ser simples.

## Modelo de negócio em avaliação

- Letra simples de usar; o trabalho pesado (organizar a empresa no Letra, medir e garantir métricas confiáveis) fica com uma consultoria.
- Remuneração com parte variável sobre o sucesso do cliente.

Riscos a resolver antes de vender:

1. **Atribuição:** medir a linha de base antes de mudar qualquer coisa.
2. **Conflito de interesse:** métricas definidas em contrato e auditáveis pelo cliente.
3. **Caixa:** modelo híbrido (valor fixo pela implantação, assinatura do Letra, parte variável).
4. **Execução do cliente:** o contrato precisa prever a não adoção.
5. **Escala:** cada projeto gera modelos de fluxo reutilizáveis (base do marketplace de fluxos).

Validação: primeiro o processo de marketing do próprio Letra (com linha de base), depois um cliente com um processo e uma métrica.

## O que o código suporta hoje (2026-11-28)

Já existe, e é a base certa:

- perfis como dados: `RoleEntity`, `AgentIdentity` e `resolveActorBinding` (`packages/types/src/orchestration-domain.ts`);
- workflows versionados (`flow-main.yaml`, `workflow-versions`);
- gate humano por item e auditoria append-only;
- execução rastreável (`RunEntity`, evidências, claims, handoffs);
- board com importação de GitHub e Linear.

Falta:

- entidade de Objetivo/Diretriz e vínculo do `Item` com ela;
- Oportunidade (sinal de cliente);
- Times e vários workflows relacionados;
- métricas de resultado e desempenho por perfil;
- generalização além de software: a política `sdlc-default.json`, os tipos de evidência e as capacidades dos executores são específicos de SDLC.

As camadas novas devem entrar somando ao modelo atual, sem reescrever o gateway, a auditoria e os gates.
