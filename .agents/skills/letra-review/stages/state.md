# Etapa `state`

**Inventário:** uma linha por operação que muda algo que dura (arquivo, banco, trava, registro), nova ou alterada, mais as operações antigas que usam o mesmo dado. Em `what`, anote quatro pontos: onde o dado foi lido, onde a trava ou transação começa, o que é gravado e quem mais grava ali.

Em cada linha:

- O que outro processo pode mudar entre a leitura e a gravação? O que acontece com a mudança dele?
- A conferência de conflito cobre tudo o que será gravado?
- Duas execuções seguidas, ou no mesmo lote, preservam o resultado uma da outra?
- O mesmo fato fica guardado em mais de um lugar? O que acontece quando eles discordam?
- Uma leitura pode juntar partes de momentos diferentes?
- A trava pode ser tirada de um dono vivo? A identidade do dono pode se repetir?

Para confirmar, intercale: leia, faça a outra mudança, grave e confira se as duas sobreviveram.
