/**
 * ITEM-172: the commands a stage's exit gate declares, inside the published
 * workflow version (`stages[].gate.commands`). The engine knows only a list of
 * commands and their exit codes; what they check is the workflow's business.
 *
 * This module has no dependencies on purpose: the publication, the flow
 * resolution and the gate read the same rules from here.
 */
import type { ResolvedGateCommand } from "@letra/types";

export const COMMANDS_CHECK_TYPE = "commands";
export const MAX_COMMAND_TIMEOUT_SECONDS = 3600;

export interface GateCommandsError {
	code: string;
	message: string;
	/** Field inside the gate object, e.g. `commands.0.run`. */
	field: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The gate says anything about commands: from here on it is a commands gate, valid or not. */
export function declaresGateCommands(gate: unknown): gate is Record<string, unknown> {
	return (
		isRecord(gate) && (gate.check_type === COMMANDS_CHECK_TYPE || gate.commands !== undefined)
	);
}

/** Every problem of the gate's command declaration; empty for a gate that declares none. */
export function gateCommandsErrors(gate: unknown): GateCommandsError[] {
	if (!declaresGateCommands(gate)) return [];
	const errors: GateCommandsError[] = [];
	const add = (code: string, field: string, message: string) =>
		errors.push({ code, field, message });
	if (gate.check_type !== COMMANDS_CHECK_TYPE)
		add(
			"GATE_COMMANDS_CHECK_TYPE_REQUIRED",
			"check_type",
			`commands requires check_type "${COMMANDS_CHECK_TYPE}"`,
		);
	if (gate.type !== "automated")
		add(
			"GATE_COMMANDS_TYPE_INVALID",
			"type",
			`check_type "${COMMANDS_CHECK_TYPE}" requires type "automated"`,
		);
	if (!Array.isArray(gate.commands) || gate.commands.length === 0) {
		add("GATE_COMMANDS_REQUIRED", "commands", "commands must list at least one command");
		return errors;
	}
	const seen = new Set<string>();
	for (const [index, raw] of gate.commands.entries()) {
		const at = `commands.${index}`;
		const command = isRecord(raw) ? raw : {};
		const id = typeof command.id === "string" ? command.id.trim() : "";
		if (!id) add("GATE_COMMAND_ID_REQUIRED", `${at}.id`, "command requires an id");
		else if (seen.has(id))
			add("GATE_COMMAND_ID_DUPLICATE", `${at}.id`, `duplicate command id ${id}`);
		seen.add(id);
		const run = command.run;
		if (
			!Array.isArray(run) ||
			run.length === 0 ||
			run.some((part) => typeof part !== "string") ||
			!(run[0] as string).trim()
		)
			add(
				"GATE_COMMAND_RUN_INVALID",
				`${at}.run`,
				"run must be a non-empty list of strings, starting with the program",
			);
		const timeout = command.timeoutSeconds;
		if (
			!Number.isInteger(timeout) ||
			(timeout as number) < 1 ||
			(timeout as number) > MAX_COMMAND_TIMEOUT_SECONDS
		)
			add(
				"GATE_COMMAND_TIMEOUT_INVALID",
				`${at}.timeoutSeconds`,
				`timeoutSeconds must be an integer from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS}`,
			);
	}
	return errors;
}

/** The declared commands; empty when the declaration is invalid, so the gate stays closed. */
export function readGateCommands(gate: unknown): ResolvedGateCommand[] {
	if (!declaresGateCommands(gate) || gateCommandsErrors(gate).length > 0) return [];
	return (gate.commands as Array<Record<string, unknown>>).map((command) => ({
		id: (command.id as string).trim(),
		run: [...(command.run as string[])],
		timeoutSeconds: command.timeoutSeconds as number,
	}));
}
