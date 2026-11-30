import type { AgentDirectionSnapshot } from "@letra/types";

export type AdapterSource = "init" | "flow-move" | "flow-ac" | "sync";

export interface HarnessDirectionCommand {
	command: string;
	label: string;
	description?: string;
}

export interface HarnessDirectionAction {
	label: string;
	description: string;
}

export interface HarnessDirectionActivity {
	kind?: string;
	objective?: string;
	mustNotDo?: string[];
	commands?: HarnessDirectionCommand[];
	nextActions?: HarnessDirectionAction[];
}

export interface HarnessDirectionData {
	harnessVersion: string;
	roleIds: string[];
	activities: HarnessDirectionActivity[];
	pendingACIds?: string[];
	primaryItemId?: string;
}

export interface HarnessItem {
	id: string;
	description: string;
	spec?: string;
	claimedBy?: string;
	claimedAt?: string;
}

export interface HandoffStep {
	command: string;
	label: string;
	recovery?: string;
}

export interface HandoffData {
	steps: HandoffStep[];
	primaryItemId: string;
	nextStageName?: string;
	disabled?: boolean;
}

export interface HarnessSnapshot {
	/** Canonical versioned direction shared with CLI and MCP consumers. */
	direction?: AgentDirectionSnapshot;
	workflowName: string;
	hasWorkflow: boolean;
	activeStage?: { id: string; name: string };
	nextStage?: { id: string; name: string };
	items: HarnessItem[];
	primaryItemId: string | null;
	specName: string | null;
	specPath: string | null;
	referenceLinks: {
		context: string;
		constitution: string;
		glossary: string;
		constraints: string;
		spec: string | null;
		workflow: string;
	};
	/** ITEM-97 AC5: references that exist but have no content (title only); they are not offered as reading. */
	emptyReferences?: Array<"constitution" | "context">;
	pendingACs: number;
	totalACs: number;
	lastSession?: {
		lastDate: string;
		actionsSummary: string;
	} | null;
	alerts?: Array<{
		id: string;
		severity: string;
		title: string;
		source: string;
		detectedAt: string;
	}>;
	currentPhase?: {
		id: string;
		label: string;
		description: string;
		harness?: {
			instructions?: string;
			checks?: string[];
		};
	};
	handoff?: HandoffData;
	harnessDirection?: HarnessDirectionData;
}

export interface HandoffWorkflowConfig {
	enabled?: boolean;
	customSteps?: HandoffStep[];
	skipSteps?: string[];
}

export interface GenerateOptions {
	source: AdapterSource;
	workflow?: {
		name: string;
		stages: Array<{ id: string; name: string; order?: number; zone?: string }>;
		items: Array<{
			id: string;
			description: string;
			stage: string;
			spec?: string;
			tasks?: Array<{ id: string; description: string; done: boolean }>;
			claimedBy?: string;
			claimedAt?: string;
			currentPhase?: string;
		}>;
		handoff?: HandoffWorkflowConfig | boolean;
	};
	activeStageId?: string;
	primaryItemId?: string;
	graveIssueCount?: number;
	workspaceDir?: string;
}

export type AdapterFormat = "at" | "text";

export interface AdapterTarget {
	tool: string;
	path: string;
	format: AdapterFormat;
	displayName: string;
}
