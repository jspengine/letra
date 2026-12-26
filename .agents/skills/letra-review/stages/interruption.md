# Etapa `interruption`

**Inventário:** uma linha por passo que deixa efeito (gravar, mover, apagar, abrir trava), na ordem em que acontece, e uma linha por recusa ou erro que a entrega cria ou altera.

Em cada passo:

- O que sobra se der erro logo depois dele? E se o processo morrer, sem passar por `catch` nem `finally`?
- Quem retoma sabe se a operação já tinha sido concluída? Depende de algo que só existia na memória?
- O desfazer apaga só o que a própria operação criou? Confere a cópia boa antes de descartar a outra?
- Rodar de novo termina o trabalho, sem repetir nem esconder o que falhou?

Em cada recusa:

- Ela responde antes de alterar qualquer coisa? Compare o estado de antes com o de depois.
- Um erro no meio pode aparecer como sucesso?

Para confirmar, provoque o erro ou encerre o processo de teste naquele ponto.
