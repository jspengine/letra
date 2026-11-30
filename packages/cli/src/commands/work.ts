import { resolve } from "node:path";
import { Command } from "commander";
import { nextWorkOperation } from "../domain-operations/service.js";
import { printJson, requireExecutor } from "./operation.js";

/**
 * ITEM-71: `letra work next --role <role>` asks for the next item of a role. Same envelope
 * and same behavior as the MCP tool `next_work`: selection, pull from `ready` and claim
 * are one request. The role comes from the published workflow, never from this file.
 */
export default function workCommand(): Command {
	const command = new Command("work").description("Ask the workflow for work (the CLI fallback of the MCP tools)");
	command
		.command("next")
		.description("Take the next eligible item of a role: select, pull from ready and claim in one request")
		.requiredOption("--role <role>", "Role asking for work")
		.option("--also-role <role...>", "Other roles the same actor holds")
		.option("--executor <id>", "Executor id (defaults to the agent session's)")
		.option("--capability <capability>", "Capability of the claim (defaults to the one of the stage's work)")
		.option("--ttl <minutes>", "Claim TTL in minutes", (value) => Number(value))
		.option("--reason <reason>", "Audited reason", "next_work")
		.option("--idempotency-key <key>", "Idempotency key")
		.action(
			async (options: {
				role: string;
				alsoRole?: string[];
				executor?: string;
				capability?: string;
				ttl?: number;
				reason: string;
				idempotencyKey?: string;
			}) => {
				printJson(
					await nextWorkOperation(resolve(process.cwd()), {
						role: options.role,
						roles: options.alsoRole,
						executorId: requireExecutor(options.executor),
						capability: options.capability,
						ttlMinutes: options.ttl,
						reason: options.reason,
						idempotencyKey: options.idempotencyKey,
					}),
				);
			},
		);
	return command;
}