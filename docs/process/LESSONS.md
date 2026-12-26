# Lições

**Subordinado a:** [Constituição](../foundation/CONSTITUTION.md). Erros que já custaram retrabalho, para não repetir. Leia antes de escrever uma spec, implementar ou revisar.

Cada lição tem a situação em que se aplica, o que fazer e a evidência. Uma reprovação pode propor uma lição no PR da própria correção; ela vale quando uma pessoa aceita o PR. Junte lições parecidas em vez de acumular, e remova a que virou teste ou regra do motor.

## Interrupção e recuperação

### L01. O processo pode morrer entre dois passos
- **Situação:** uma operação move ou grava mais de um arquivo.
- **Lição:** `catch` não roda numa queda. Registre a intenção antes de cada passo e teste a morte do processo em cada intervalo, não só a exceção.
- **Evidência:** ITEM-154, R1 (P1): a queda entre mover o legado e instalar o banco deixou o workspace sem estado.

### L02. Depois do ponto de confirmação, não se desfaz
- **Situação:** há um passo que torna o resultado definitivo.
- **Lição:** decida pelo que está no disco, não por uma variável em memória. Antes desse passo, desfaz; depois dele, só termina.
- **Evidência:** ITEM-154, R2 (P1-A) e R3 (P2-A).

### L03. Confira antes de apagar a última cópia
- **Situação:** a operação restaura arquivos e remove backup ou temporários.
- **Lição:** compare com o manifesto antes de remover, e apague só o que o próprio processo comprovadamente criou.
- **Evidência:** ITEM-154, R2 (P1-B) e R8 (P2-A).

### L04. Uma recusa não altera nada
- **Situação:** a operação pode recusar por estado inesperado.
- **Lição:** faça todas as conferências antes da primeira escrita e prove com uma cópia integral de antes e depois.
- **Evidência:** ITEM-154, R2 (P2-A).

### L05. Execute a instrução que a mensagem dá
- **Situação:** o erro recomenda um comando ou um procedimento manual.
- **Lição:** teste a sequência mensagem, comando indicado e recuperação concluída, em todos os estados iniciais. O teste não pode fazer uma limpeza que a mensagem não ensina.
- **Evidência:** ITEM-154, R3 (P1-B), R4 (P2-A) e R5 (P2-B).

## Concorrência

### L06. Mude o estado lido sob a trava
- **Situação:** a operação lê, calcula e grava.
- **Lição:** releia sob a trava e altere só os campos da operação. Gravar o documento ou o item lido antes apaga o que outro salvou no intervalo.
- **Evidência:** ITEM-141, R1 (P1) e R3 (P1).

### L07. Confira o dono antes de mexer na trava
- **Situação:** uma trava parece abandonada.
- **Lição:** copie e identifique o dono antes de retirar. PID vivo não prova quem é o processo, e nunca se manda a pessoa encerrar um processo não identificado.
- **Evidência:** ITEM-154, R2 (P2-B) e R7 (P2-A).

### L08. A origem pode mudar depois do inventário
- **Situação:** a operação lista arquivos e age mais tarde.
- **Lição:** refaça a lista sob a trava. Arquivo novo e operação confirmada ainda não projetada também contam como mudança.
- **Evidência:** ITEM-154, R3 (P1-A) e R4 (P1-A).

## Escopo e prova

### L09. Uma regra vale em todos os caminhos
- **Situação:** o AC diz "todo", "só" ou "nenhum".
- **Lição:** procure todos os chamadores e proteja com teste de arquitetura. Uma exceção na lista de permitidos é um AC não atendido, a menos que a spec a preveja.
- **Evidência:** ITEM-139, R1 (P2) e ITEM-140, R1 (P2).

### L10. A saída real também precisa estar limpa
- **Situação:** a operação gera relatório, log ou mensagem.
- **Lição:** confira a saída do comando, não só a do teste. Caminhos da máquina e nomes de usuário não aparecem.
- **Evidência:** ITEM-154, R1 (P2).

### L11. Comando documentado é comando testado
- **Situação:** a documentação ou o changelog ensina comandos da CLI.
- **Lição:** confira cada comando e opção contra a CLI real daquela versão, de preferência num teste.
- **Evidência:** ITEM-142, R1 (P2-A).
