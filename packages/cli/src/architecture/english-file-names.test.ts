import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Code is named in English (docs/process/CODING_CONVENTIONS.md): files and
 * folders under packages/, apps/, e2e/ and scripts/. A name is split into words
 * (kebab, snake, dots and camelCase) and refused when a word is a common
 * Portuguese one or the name has an accent. Identifiers inside the code are left
 * to code review; documentation and workspace content are out of scope.
 */
const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");
const ROOTS = ["packages", "apps", "e2e", "scripts"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", ".vite", "test-results"]);

const PORTUGUESE = new Set([
	"adaptador",
	"antigo",
	"antigos",
	"arquivo",
	"arquivos",
	"banco",
	"caminho",
	"caminhos",
	"com",
	"conduzivel",
	"contexto",
	"da",
	"dados",
	"das",
	"de",
	"do",
	"dos",
	"ensina",
	"escrita",
	"estado",
	"estagio",
	"gravar",
	"leitura",
	"limpa",
	"limpo",
	"motor",
	"nasce",
	"neutro",
	"nome",
	"nomes",
	"para",
	"passagem",
	"pasta",
	"pela",
	"pelo",
	"por",
	"publicacao",
	"que",
	"raiz",
	"revisao",
	"sem",
	"sessao",
	"so",
	"tarefa",
	"tarefas",
	"uma",
	"versao",
	"versoes",
]);

function namesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		if (SKIPPED_DIRS.has(name) || name.startsWith(".")) return [];
		const path = join(dir, name);
		return statSync(path).isDirectory() ? [path, ...namesUnder(path)] : [path];
	});
}

function words(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9À-ɏ]+/)
		.filter(Boolean);
}

describe("code is named in English", () => {
	it("no file or folder of code has a Portuguese word or an accent in its name", () => {
		const offenders = ROOTS.flatMap((root) => {
			const base = join(REPO, root);
			try {
				statSync(base);
			} catch {
				return [];
			}
			return namesUnder(base);
		})
			.map((path) => relative(REPO, path).split(sep).join("/"))
			.filter((path) => {
				const name = path.slice(path.lastIndexOf("/") + 1);
				return /[^\x00-\x7f]/.test(name) || words(name).some((word) => PORTUGUESE.has(word));
			});
		expect(offenders).toEqual([]);
	});
});
