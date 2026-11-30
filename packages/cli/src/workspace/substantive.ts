import { existsSync, readFileSync } from "node:fs";

/**
 * ITEM-97 AC5: a reference that is empty, or only a title and comments, is not worth a
 * mandatory read. It is listed as a reference only when it has something to say.
 */
export function hasSubstantiveContent(path: string): boolean {
	if (!existsSync(path)) return false;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return false;
	}
	const body = text
		.replace(/<!--[\s\S]*?-->/g, "")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !/^#{1,6}\s/.test(line));
	return body.length > 0;
}