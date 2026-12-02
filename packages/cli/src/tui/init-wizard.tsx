import React, { useEffect, useState } from "react";
import { Box, Text, useInput, render, Spacer } from "ink";
import { supportedAdapterTools } from "../adapters/registry.js";

const LOGO = `
   __         __
  / /_____ _/ /____  ____
 / __/ __ \`/ __/ _ \\/ __ \\
/ /_/ /_/ / /_/  __/ / / /
\\__/\\__,_/\\__/\\___/_/ /_/
`;

const PROJECT_TYPES = ["web-app", "cli", "library", "mobile"] as const;

const TOOL_OPTIONS = supportedAdapterTools().map((adapter) => ({ id: adapter.id, label: adapter.label }));

/** What the wizard asks; what a flag already decided is not asked again (ITEM-100). */
export interface WizardOptions {
	askType: boolean;
	askTools: boolean;
	/** The type and the tools the wizard starts from. */
	projectType: string;
	tools: string[];
}

export interface WizardResult {
	projectType: string;
	tools: string[];
}

/** Marks or unmarks one tool, keeping the registry order. */
export function toggleTool(selected: readonly string[], id: string): string[] {
	const next = selected.includes(id) ? selected.filter((tool) => tool !== id) : [...selected, id];
	return TOOL_OPTIONS.map((option) => option.id).filter((tool) => next.includes(tool));
}

function WelcomeStep({ onNext }: { onNext: () => void }) {
	useInput((_input, key) => {
		if (key.return || _input === " ") onNext();
	});

	return (
		<Box flexDirection="column" alignItems="center" paddingY={1}>
			<Text color="cyan">{LOGO}</Text>
			<Text bold> Bem-vindo ao Letra! </Text>
			<Text dimColor> Specification-Driven Development </Text>
			<Spacer />
			<Text dimColor> Pressione Enter para continuar </Text>
		</Box>
	);
}

interface SelectStepProps {
	title: string;
	options: readonly { id: string; label: string }[];
	selected: string;
	onSelect: (id: string) => void;
	onConfirm: () => void;
}

function SelectStep({ title, options, selected, onSelect, onConfirm }: SelectStepProps) {
	const [cursor, setCursor] = useState(0);

	useInput((_input, key) => {
		if (key.upArrow) {
			setCursor((p) => (p > 0 ? p - 1 : options.length - 1));
		} else if (key.downArrow) {
			setCursor((p) => (p < options.length - 1 ? p + 1 : 0));
		} else if (key.return) {
			onSelect(options[cursor].id);
			onConfirm();
		}
	});

	return (
		<Box flexDirection="column" paddingY={1}>
			<Text bold> {title} </Text>
			<Spacer />
			{options.map((opt, i) => (
				<Box key={opt.id} marginY={0}>
					<Text color={i === cursor ? "cyan" : undefined}>
						{i === cursor ? " > " : "   "}
						{opt.label}
						{selected === opt.id ? "  (selecionado)" : ""}
					</Text>
				</Box>
			))}
			<Spacer />
			<Text dimColor> Setas: navegar | Enter: confirmar </Text>
		</Box>
	);
}

interface MultiSelectStepProps {
	title: string;
	options: readonly { id: string; label: string }[];
	selected: readonly string[];
	onToggle: (id: string) => void;
	onConfirm: () => void;
}

function MultiSelectStep({ title, options, selected, onToggle, onConfirm }: MultiSelectStepProps) {
	const [cursor, setCursor] = useState(0);

	useInput((input, key) => {
		if (key.upArrow) {
			setCursor((p) => (p > 0 ? p - 1 : options.length - 1));
		} else if (key.downArrow) {
			setCursor((p) => (p < options.length - 1 ? p + 1 : 0));
		} else if (input === " ") {
			onToggle(options[cursor].id);
		} else if (key.return) {
			onConfirm();
		}
	});

	return (
		<Box flexDirection="column" paddingY={1}>
			<Text bold> {title} </Text>
			<Spacer />
			{options.map((opt, i) => (
				<Box key={opt.id} marginY={0}>
					<Text color={i === cursor ? "cyan" : undefined}>
						{i === cursor ? " > " : "   "}[{selected.includes(opt.id) ? "x" : " "}] {opt.label}
					</Text>
				</Box>
			))}
			<Spacer />
			<Text dimColor> Setas: navegar | Espaço: marcar | Enter: confirmar (nenhuma marcada = sem arquivos de ferramenta) </Text>
		</Box>
	);
}

function PreviewStep({
	projectType,
	tools,
	onConfirm,
	onBack,
}: {
	projectType: string;
	tools: readonly string[];
	onConfirm: () => void;
	onBack: () => void;
}) {
	useInput((_input, key) => {
		if (key.return) onConfirm();
		if (key.escape) onBack();
	});

	const labels = tools.map((id) => TOOL_OPTIONS.find((option) => option.id === id)?.label ?? id);

	return (
		<Box flexDirection="column" paddingY={1}>
			<Text bold> Preview do Setup </Text>
			<Spacer />
			<Box flexDirection="column" paddingX={2}>
				<Text>
					{" "}
					Tipo de projeto: <Text bold>{projectType}</Text>
				</Text>
				<Text>
					{" "}
					Ferramentas de IA: <Text bold>{labels.length > 0 ? labels.join(", ") : "nenhuma"}</Text>
				</Text>
			</Box>
			<Spacer />
			<Box flexDirection="column" paddingX={2}>
				<Text dimColor> Será criado: </Text>
				<Text dimColor> - workspace (contexto, constituição, specs) </Text>
				{labels.length > 0 ? (
					<Text dimColor> - arquivos de instrução das ferramentas marcadas </Text>
				) : null}
			</Box>
			<Spacer />
			<Text dimColor> Enter: criar | Esc: voltar </Text>
		</Box>
	);
}

function ProgressStep({ done }: { done: boolean }) {
	return (
		<Box flexDirection="column" alignItems="center" paddingY={1}>
			<Text> {done ? " Criado com sucesso!" : " Criando..."} </Text>
			<Spacer />
			<Text color={done ? "green" : "yellow"}>{done ? "  Workspace configurado" : "  Configurando..."}</Text>
		</Box>
	);
}

export async function runInitWizard(options: WizardOptions): Promise<WizardResult> {
	return new Promise((resolve, reject) => {
		const { waitUntilExit } = render(<WizardApp options={options} onDone={resolve} />);
		waitUntilExit()
			.then(() => {})
			.catch(reject);
	});
}

type Step = "welcome" | "type" | "tools" | "preview";

function WizardApp({ options, onDone }: { options: WizardOptions; onDone: (result: WizardResult) => void }) {
	const steps: Step[] = [
		"welcome",
		...(options.askType ? (["type"] as const) : []),
		...(options.askTools ? (["tools"] as const) : []),
		"preview",
	];
	const [index, setIndex] = useState(0);
	const [projectType, setProjectType] = useState<string>(options.projectType);
	const [tools, setTools] = useState<string[]>(options.tools);
	const [creating, setCreating] = useState(false);
	const [created, setCreated] = useState(false);

	useEffect(() => {
		if (!creating) return;
		const finish = setTimeout(() => {
			setCreated(true);
			setTimeout(() => onDone({ projectType, tools }), 500);
		}, 10);
		return () => clearTimeout(finish);
	}, [creating, onDone, projectType, tools]);

	if (creating) return <ProgressStep done={created} />;

	const next = () => setIndex((i) => Math.min(i + 1, steps.length - 1));
	switch (steps[index]) {
		case "welcome":
			return <WelcomeStep onNext={next} />;
		case "type":
			return (
				<SelectStep
					title="Tipo de projeto?"
					options={PROJECT_TYPES.map((t) => ({ id: t, label: t }))}
					selected={projectType}
					onSelect={setProjectType}
					onConfirm={next}
				/>
			);
		case "tools":
			return (
				<MultiSelectStep
					title="Ferramentas de IA que você usa?"
					options={TOOL_OPTIONS}
					selected={tools}
					onToggle={(id) => setTools((current) => toggleTool(current, id))}
					onConfirm={next}
				/>
			);
		case "preview":
			return (
				<PreviewStep
					projectType={projectType}
					tools={tools}
					onConfirm={() => setCreating(true)}
					onBack={() => setIndex((i) => Math.max(i - 1, 0))}
				/>
			);
		default:
			return null;
	}
}
