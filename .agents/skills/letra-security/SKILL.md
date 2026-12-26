---
name: letra-security
description: Faz a análise de segurança de um item do Letra já revisado e emite o parecer. Use no estágio de segurança, antes do gate humano.
---

# Análise de segurança de um item do Letra

É uma análise defensiva do diff do item. Quem analisa não implementou e não corrige: descreve e devolve.

## Escopo

1. Consulte a direção e faça o claim com o papel e a capability que ela indicar.
2. Fixe a base e o commit examinado, e cite os dois no relatório. Leia numa cópia sua, não na pasta principal.
3. Confira que o hook de segurança do Letra examinou esse commit. Ele olha a pasta registrada, que pode estar em outra branch (ITEM-152). Se não examinou, diga isso: o "clear" dele não vale para o diff.

## O que verificar

- **Caminhos e escrita:** destino real dentro das raízes, links, `..`, e escrita só pelo portão.
- **Dados lidos do disco:** diários, manifestos e JSON são validados por inteiro antes de decidir o que mover ou apagar.
- **Remoção:** só apaga o que o próprio processo comprovadamente criou.
- **Autorização:** agente não chega a uma ação humana por nenhuma rota, inclusive pela MCP e pelo board.
- **Concorrência:** troca do arquivo ou da trava entre a conferência e o uso.
- **Comandos externos:** argumentos em lista, sem shell com dado do usuário.
- **Exposição:** segredos, nomes de usuário e caminhos da máquina em saída, log, relatório e diff.
- **Dependências:** pacotes novos ou atualizados.

Não abra arquivos de credenciais ou chaves. Se encontrar um segredo, informe o local e nunca o valor.

## Parecer

Cada achado traz severidade, arquivo e linha no commit examinado, cenário concreto, impacto e correção mínima. Separe o que foi executado do que foi só lido, e liste os testes que foram pulados.

- **Sem achado bloqueante:** `Security clear. Awaiting approval.` A aprovação é humana.
- **Com achado bloqueante:** peça retrabalho, com um critério por achado.

Um risco aceito por decisão humana registrada não volta como achado; cite a decisão.
