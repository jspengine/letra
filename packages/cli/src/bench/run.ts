import { runBenchCli } from "./cli.js";

/**
 * Entry point of `npm run bench:context` (ITEM-49a). A development tool, not a
 * public `letra` command, so it does not grow the CLI surface agents read.
 * See cli.ts for the arguments.
 */

// `npm -w` runs inside packages/cli; INIT_CWD is where the user typed the command.
const base = process.env.INIT_CWD ?? process.cwd();

runBenchCli(process.argv.slice(2), base)
	.then((result) => {
		process.stdout.write(`${result.text}\n`);
	})
	.catch((error: unknown) => {
		process.stderr.write(
			`bench:context failed: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	});
