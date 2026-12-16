# Convenções de código

## Nomes em inglês

Todo nome definido no código-fonte é escrito em inglês. A regra vale para:

- arquivos e pastas de código, testes inclusive (`packages/`, `apps/`, `e2e/`, `scripts/`);
- classes, interfaces, tipos e enums;
- funções, métodos e variáveis;
- propriedades, campos de JSON e colunas do banco;
- códigos de motivo (`reasonCode`), ids de operação, de gate e de evento.

Use kebab-case nos arquivos (`state-only-in-database.test.ts`), PascalCase em componentes React e classes, e camelCase em funções, variáveis e propriedades, como o restante da base.

Fora da regra:

- o texto que uma pessoa lê: mensagens da CLI e do board, motivos de recusa, descrições de `describe`/`it`, comentários;
- a documentação em `docs/`, inclusive os nomes dos arquivos;
- o conteúdo do workspace do Letra (specs, itens, ACs).

Um nome que repete um termo de domínio em português (por exemplo, o id de uma spec) é dado, não nome: entra como string, nunca como identificador.

O teste `packages/cli/src/architecture/english-file-names.test.ts` recusa nomes de arquivo de código com palavras comuns em português ou com acentos. Ele não cobre identificadores; a revisão de código cobre.

Adotada em 16/12/2026.
