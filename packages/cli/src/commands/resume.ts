import { resolve } from "node:path";
import { resolveSessionExecutor } from "../identity/session-executor.js";
import { Command } from "commander";
import { withWorkspaceOf } from "../workspace/entry.js";

export default function resumeCommand(): Command {
	return new Command("resume")
		.description(
			"What an agent needs to resume work: workspace, items in progress, last handoff, next step, what waits on a human (read-only, ~1,500 chars)",
		)
		.option("--json", "Output the same information as structured JSON")
		.action(async (options: { json?: boolean }) => {
			const { buildResume, renderResume } = await import("../agent-direction/resume.js");
			const resume = buildResume(resolve(process.cwd()), Date.now(), resolveSessionExecutor()?.id ?? null);
			console.log(options.json ? JSON.stringify(withWorkspaceOf(resume), null, 2) : renderResume(resume));
		});
}
