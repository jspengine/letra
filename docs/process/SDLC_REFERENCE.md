# SDLC de referência agnóstico
Fluxo conceitual, não contrato DSL nem descrição do runtime atual.
```mermaid
flowchart TD
 D[Discovery] --> S[Design e especificação]
 S --> H{Revisão humana}
 H -->|Rejeitar| S
 H -->|Aprovar| I[Implementação]
 I --> R[Revisão técnica e testes]
 R -->|Falha| I
 R -->|OK| G{Revisão humana}
 G -->|Mudança material| S
 G -->|Correção sem mudança de contrato| I
 G -->|Aceitar| P[PR e evidências]
 P --> F[Done]
```
Papéis: produto define intenção; arquitetura avalia desenho; executor implementa; revisor verifica; humano autorizado decide gates. Papéis podem ser humanos ou agentes conforme política, exceto autoridade humana reservada. Contratos: intenção, requisitos, especificação, plano, implementação, evidência e decisão; não exigem entidades separadas. Estados de bloqueio/cancelamento e retomada devem ser avaliados. Done exige aceitação e evidências, não apenas código. Não impor SCM, linguagem, SO ou modelo ao núcleo.

Referência: [Constituição](../foundation/CONSTITUTION.md), CON-002 e CON-004. O fluxo executável do Letra é o declarado no workflow do workspace, não este diagrama.
