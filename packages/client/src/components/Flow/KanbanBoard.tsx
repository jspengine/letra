import { useState, useCallback, useRef, useEffect } from "react";
import type { ResolvedSpec, Workflow, Item } from "@letra/types";
import { Badge, Icon, Button, Progress, Card, CardContent, Tag, AgentAvatar, Input, Tooltip, ButtonGroup, ButtonGroupItem, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuItem } from "@letra/ui";
import type { AgentIdentity } from "@letra/types";
import { cn } from "../../lib/utils";
import { computeSlug } from "../../lib/item-utils";
import { projectKanbanCard } from "../../lib/kanban-card-projection";
import {
	doneStageIds,
	humanGateStageIds,
	itemOperationalState,
	orderedStages,
	stageActionLabel,
	stagePresentation,
	type ActiveFlowDefinition,
	type OperationalState,
} from "../../lib/active-flow";
import GateDecisionActions from "./GateDecisionActions";

interface Props {
	workflow: Workflow;
	activeFlow: ActiveFlowDefinition | null;
	onSelectItem: (id: string) => void;
	onDropItem: (itemId: string, targetStageId: string) => void;
	onApproveGate?: (gateId: string) => void;
	onItemDecided?: () => void;
	allowDrop?: (item: Workflow["items"][0], targetStageId: string) => boolean;
	specRefreshKey?: number;
	onAddItem?: () => void;
	onOpenSpec?: () => void;
	filter?: string;
	className?: string;
}

function computeItemState(state: OperationalState): {
	key: OperationalState;
	label: string;
	variant: "amber" | "success" | "info" | "error" | "agent";
	tagVariant: "default" | "agent" | "success" | "info" | "warning" | "danger";
	action: string;
	icon: "check-circle" | "clock" | "chevron-right" | "shield" | "circle";
	animate: string;
} {
	if (state === "done")
		return {
			key: state,
			label: "Concluído",
			variant: "success",
			tagVariant: "success",
			action: "Sem ação pendente",
			icon: "check-circle",
			animate: "",
		};
	if (state === "waiting")
		return {
			key: state,
			label: "Precisa de atenção",
			variant: "amber",
			tagVariant: "warning",
			action: "Revisar decisão humana",
			icon: "clock",
			animate: "animate-timeline-dot",
		};
	if (state === "blocked")
		return {
			key: state,
			label: "Bloqueado",
			variant: "error",
			tagVariant: "danger",
			action: "Examinar bloqueio",
			icon: "shield",
			animate: "",
		};
	if (state === "running")
		return {
			key: state,
			label: "Em andamento",
			variant: "agent",
			tagVariant: "agent",
			action: "Acompanhar trabalho ativo",
			icon: "chevron-right",
			animate: "animate-agent-running",
		};
	return {
		key: state,
		label: "Aguardando executor",
		variant: "info",
		tagVariant: "default",
		action: "Aguardando responsável",
		icon: "circle",
		animate: "",
	};
}

function emptyStateForFilter(filter: string): { title: string; description: string } {
	if (filter === "attention") {
		return {
			title: "Nenhum trabalho precisa de atenção agora.",
			description: "Gates humanos e bloqueios aparecerão aqui quando exigirem revisão.",
		};
	}
	if (filter === "running") {
		return {
			title: "Nenhum trabalho está em andamento.",
			description: "Quando um item estiver associado a um ator, ele aparecerá neste recorte.",
		};
	}
	if (filter === "queued") {
		return {
			title: "Nenhum trabalho está na fila.",
			description:
				"Itens sem responsável declarado aparecerão aqui antes de entrarem em andamento.",
		};
	}
	if (filter === "done") {
		return {
			title: "Nenhum trabalho concluído ainda.",
			description: "Itens em estágios finais aparecerão neste recorte.",
		};
	}
	return {
		title: "Nenhum trabalho neste fluxo.",
		description: "Crie um item quando houver algo para supervisionar.",
	};
}

function ItemCard({
	item,
	workflow,
	activeFlow,
	specs,
	agents,
	onClick,
	onItemDecided,
	onOpenSpec,
	onDragStart,
	onDragEnd,
}: {
	item: Workflow["items"][0];
	workflow: Workflow;
	activeFlow: ActiveFlowDefinition | null;
	specs: ResolvedSpec[];
	agents: AgentIdentity[];
	onClick: () => void;
	onItemDecided?: () => void;
	onOpenSpec?: () => void;
	onDragStart: (e: React.DragEvent) => void;
	onDragEnd: (e: React.DragEvent) => void;
}) {
	const slug = computeSlug(item, specs, workflow);
	const lastMigration = item.workflowMigrationHistory?.at(-1);
	const projection = projectKanbanCard(item, workflow, activeFlow, specs, agents);
	const isHumanGate = humanGateStageIds(workflow, activeFlow).has(item.stage);
	const state = computeItemState(itemOperationalState(item, workflow, activeFlow));

	const linkedSpec = item.spec ? specs.find((s) => s.id === item.spec) : null;
	const progress = linkedSpec
		? (() => {
				const acDone = (linkedSpec.content.match(/-\s+\[x\]/g) || []).length;
				const acTotal = (linkedSpec.content.match(/-\s+\[(\s|x)\]/g) || []).length;
				return {
					done: acDone,
					total: acTotal,
					label: acTotal > 0 ? `${acDone}/${acTotal} critérios` : "Sem critérios",
					source: "Critérios",
				};
			})()
		: item.tasks && item.tasks.length > 0
			? {
					done: item.tasks.filter((task) => task.done).length,
					total: item.tasks.length,
					label: `${item.tasks.filter((task) => task.done).length}/${item.tasks.length} tarefas`,
					source: "Tarefas",
				}
			: {
					done: 0,
					total: 0,
					label: "Sem checklist",
					source: "Evidência",
				};

	const agent = projection.identity;
	const agentName = projection.identity?.displayName ?? "Não atribuído";
	const persona = projection.persona;
	const isRunning = state.key === "running";
	const hasProgress = progress.total > 0;
	const progressValue = progress.total > 0 ? progress.done : 0;
	const progressMax = progress.total > 0 ? progress.total : 1;
	const progressState =
		state.key === "blocked"
			? "error"
			: state.key === "waiting"
				? "warning"
				: state.key === "done"
					? "complete"
					: state.key === "running"
						? "agent"
						: "default";
	const title = item.description?.trim() || linkedSpec?.id || slug;
	const cardBorder =
		state.key === "blocked"
			? "var(--color-danger)"
			: state.key === "waiting"
				? "var(--color-primary)"
				: isRunning
					? "var(--color-agent)"
					: isHumanGate
						? "var(--color-success)"
						: "var(--color-border)";
	const cardBackground =
		state.key === "blocked"
			? "color-mix(in oklch, var(--color-danger) 5%, var(--color-bg-surface))"
			: state.key === "waiting"
				? "color-mix(in oklch, var(--color-primary) 6%, var(--color-bg-surface))"
				: isRunning
					? "color-mix(in oklch, var(--color-agent) 5%, var(--color-bg-surface))"
					: "var(--color-bg-surface)";

	return (
		<Card
			variant={isRunning ? "agent" : "default"}
			className={cn(
				"app-board-card cursor-grab select-none active:cursor-grabbing hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
				isHumanGate && "animate-human-pulse",
				item.claimedBy && "ring-1",
			)}
			style={{ borderColor: cardBorder, background: cardBackground }}
			data-claimed={item.claimedBy ? "true" : "false"}
			data-gate={isHumanGate ? "true" : "false"}
			data-running={isRunning ? "true" : "false"}
			draggable
			role="group"
			tabIndex={0}
			aria-label={`Abrir ${item.id}: ${title}`}
			onClick={onClick}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") {
					event.preventDefault();
					onClick();
				}
			}}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
		>
			<CardContent className="min-w-0 gap-3 p-3.5">
				<div className="grid min-w-0 gap-2">
					<div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
						<span className="min-w-0 truncate font-mono text-[11px] font-medium text-[var(--color-text-tertiary)]">
							{item.id}
						</span>
						<Badge
							variant={state.variant}
							tone="soft"
							className={cn("max-w-full shrink-0", state.animate)}
							icon={state.icon}
						>
							{state.label}
						</Badge>
					</div>
					<h3 className="line-clamp-3 text-body-sm font-semibold leading-snug text-[var(--color-text-primary)]">
						{title}
					</h3>
					{lastMigration && (
						<p className="text-caption text-[var(--color-text-secondary)]">
							Última migração: {lastMigration.fromStageId} → {lastMigration.toStageId}
						</p>
					)}
				</div>

				<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-caption text-[var(--color-text-secondary)]">
					<Tag variant={item.claimedBy ? "agent" : "default"}>
						{agent ? <AgentAvatar agent={agent} size="sm" /> : <Icon name={item.claimedBy ? "bot" : "circle"} size={10} />}
						{agentName}
					</Tag>
					<Tag>{persona}</Tag>
					{!item.claimedBy && agent?.status === "offline" ? <Tag variant="warning">Executor offline</Tag> : null}
				</div>

				{hasProgress ? (
					<div className="grid gap-1">
						<div className="flex items-center justify-between gap-2">
							<span className="text-caption font-medium text-[var(--color-text-secondary)]">
								{progress.source}
							</span>
							<span className="text-caption tabular-nums text-[var(--color-text-secondary)]">
								{progress.label}
							</span>
						</div>
						<Progress
							value={progressValue}
							max={progressMax}
							size="xs"
							state={progressState}
						/>
					</div>
				) : null}

				{isHumanGate ? (
					<div
						className="grid gap-2 rounded-[var(--radius-md)] border border-[color-mix(in_oklch,var(--color-success)_35%,var(--color-border))] bg-[color-mix(in_oklch,var(--color-success)_6%,var(--color-bg-surface))] p-2"
						onClick={(event) => event.stopPropagation()}
					>
						<div className="flex items-center gap-2 text-caption font-medium text-[var(--color-success)]">
							<Icon name="clock" size={12} />
							<span>Aprovação necessária</span>
						</div>
						<GateDecisionActions itemId={item.id} onDecided={onItemDecided} />
					</div>
				) : null}

				<div className="flex items-center justify-end pt-1">
					<Button type="button" size="sm" variant="secondary" onClick={(event) => { event.stopPropagation(); onClick(); }} aria-label={`Acompanhar trabalho ativo de ${item.id}`}>
						<Icon name="activity" size={12} /> Acompanhar trabalho ativo
					</Button>
				</div>
			</CardContent>
		</Card>
	);
}

export default function KanbanBoard({
	workflow,
	activeFlow,
	onSelectItem,
	onDropItem,
	onApproveGate,
	onItemDecided,
	allowDrop,
	specRefreshKey,
	onAddItem,
	onOpenSpec,
	filter = "all",
	className,
}: Props) {
	const [dragOver, setDragOver] = useState<string | null>(null);
		const [draggingId, setDraggingId] = useState<string | null>(null);
		const [searchQuery, setSearchQuery] = useState("");
		const [selectedStage, setSelectedStage] = useState<string | null>(null);
			const [specs, setSpecs] = useState<ResolvedSpec[]>([]);
	const [agents, setAgents] = useState<AgentIdentity[]>([]);
	const dragItem = useRef<Workflow["items"][0] | null>(null);

	const loadSpecs = useCallback(async () => {
		try {
			const res = await fetch("/api/specs");
			if (!res.ok) return;
			const list: ResolvedSpec[] = await res.json();
			setSpecs(list);
		} catch {
			/* ignore */
		}
	}, []);

	useEffect(() => {
		loadSpecs();
		fetch("/api/agents").then((r) => r.json()).then((d) => Array.isArray(d) && setAgents(d)).catch(() => {});
	}, [loadSpecs]);

	useEffect(() => {
		if (specRefreshKey) loadSpecs();
	}, [specRefreshKey, loadSpecs]);

	const handleDragStart = useCallback(
		(e: React.DragEvent, itemId: string) => {
			const item = workflow.items.find((it) => it.id === itemId);
			if (!item) return;
			dragItem.current = item;
			setDraggingId(itemId);
			e.dataTransfer.setData("text/plain", itemId);
			e.dataTransfer.dropEffect = "move";
		},
		[workflow.items],
	);

	const handleDragEnd = useCallback(() => {
		setDragOver(null);
		setDraggingId(null);
		dragItem.current = null;
	}, []);

	const handleDragOver = useCallback((e: React.DragEvent) => {
		e.preventDefault();
		e.dataTransfer.dropEffect = "move";
	}, []);

	const handleDragEnter = useCallback((stageId: string) => {
		setDragOver(stageId);
	}, []);

	const handleDragLeave = useCallback(() => {
		setDragOver(null);
	}, []);

	const handleDrop = useCallback(
		(e: React.DragEvent, targetStageId: string) => {
			e.preventDefault();
			setDragOver(null);
			const itemId = e.dataTransfer.getData("text/plain");
			const item = workflow.items.find((it) => it.id === itemId);
			if (!item) return;
			if (item.stage === targetStageId) return;
			if (allowDrop && !allowDrop(item, targetStageId)) return;
			onDropItem(itemId, targetStageId);
		},
		[workflow.items, allowDrop, onDropItem],
	);

	const gateStages = humanGateStageIds(workflow, activeFlow);
	const doneStages = doneStageIds(workflow, activeFlow);
	const stageCols = orderedStages(workflow, activeFlow).map((stage) => ({
		id: stage.id,
		label: stage.name,
		color: stagePresentation(stage).color,
		gate: gateStages.has(stage.id),
	}));

	const stageIds = new Set(stageCols.map((column) => column.id));
	const pinnedWithoutStage = new Set(workflow.itemsWithoutStage);
	const isUnplaced = (item: Item) => pinnedWithoutStage.has(item.id) || !stageIds.has(item.stage);

	const filterMap: Record<string, (item: Item) => boolean> = {
		all: () => true,
		attention: (it) => {
			const state = itemOperationalState(it, workflow, activeFlow);
			return state === "waiting" || state === "blocked";
		},
		running: (it) => itemOperationalState(it, workflow, activeFlow) === "running",
		queued: (it) => itemOperationalState(it, workflow, activeFlow) === "idle",
		done: (it) => doneStages.has(it.stage),
	};
	const activeFilter = filterMap[filter] || filterMap.all;
		const visibleItems = workflow.items.filter((item) => {
			if (!activeFilter(item)) return false;
			if (!searchQuery.trim()) return true;
			const query = searchQuery.toLowerCase();
			return (
				item.id.toLowerCase().includes(query) ||
				item.description.toLowerCase().includes(query)
			);
		});
	const emptyState = emptyStateForFilter(filter);
	const unplacedItems = visibleItems.filter(isUnplaced);

	function renderColumn(col: (typeof stageCols)[0]) {
		const columnItems = workflow.items.filter((item) => item.stage === col.id && !isUnplaced(item));
		const items = columnItems.filter(activeFilter);
		const isOver = dragOver === col.id;
		const isHumanGate = col.gate;
		const hasAnyItems = columnItems.length > 0;

		return (
			<div
				key={col.id}
				className="flex min-h-[200px] w-[18rem] min-w-[18rem] flex-none flex-col gap-2 xl:w-[19.5rem] xl:min-w-[19.5rem]"
			>
				<div
					className="app-board-column-header flex items-center justify-between px-1 pb-1"
					data-gate={isHumanGate && hasAnyItems ? "true" : "false"}
				>
					<div className="flex min-w-0 items-center gap-2">
												{isHumanGate && hasAnyItems ? (
													<div className="w-2 h-4 rounded-full bg-[var(--color-success)] animate-timeline-dot" />
												) : (
													<div
														className="w-1.5 h-4 rounded-full"
														style={{ background: col.color }}
													/>
												)}
												<span
													className={cn(
														"min-w-0 truncate text-xs font-semibold",
														isHumanGate && hasAnyItems && "text-[var(--color-success)]",
													)}
												>
													{col.label}
												</span>
												<Badge
													variant={isHumanGate && hasAnyItems ? "amber" : "info"}
													className={cn(
														"shrink-0 text-caption px-1.5",
														isHumanGate && hasAnyItems && "animate-pulse",
													)}
												>
													{columnItems.length}
												</Badge>
											</div>
											<Tooltip content={col.id} position="bottom">
												<button
													className="text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] text-xs ml-auto"
													onClick={() => setSelectedStage(col.id)}
													title="Informações do estágio"
												>
													<Icon name="info" size={12} />
												</button>
											</Tooltip>
				</div>

				<div
					className="app-board-dropzone flex flex-col gap-2 p-2"
					data-over={isOver ? "true" : "false"}
					data-gate={isHumanGate && hasAnyItems ? "true" : "false"}
					onDragOver={handleDragOver}
					onDragEnter={() => handleDragEnter(col.id)}
					onDragLeave={handleDragLeave}
					onDrop={(e) => handleDrop(e, col.id)}
				>
					{items.length === 0 && !isOver && (
						<div className="flex items-center justify-center h-full py-4">
							<span className="app-board-empty text-[11px]">Vazio</span>
						</div>
					)}

					{items.map((item) => (
						<ItemCard
							key={item.id}
							item={item}
							workflow={workflow}
							activeFlow={activeFlow}
							specs={specs}
							agents={agents}
							onClick={() => onSelectItem(item.id)}
							onItemDecided={onItemDecided}
							onOpenSpec={item.spec && onOpenSpec ? onOpenSpec : undefined}
							onDragStart={(e) => handleDragStart(e, item.id)}
							onDragEnd={handleDragEnd}
						/>
					))}

				</div>
			</div>
		);
	}

	return (
			<div className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-4 p-4", className)}>
				{/* Busca textual */}
				<div className="flex items-center gap-2">
										<Input
											placeholder="Buscar item por ID ou descrição..."
											value={searchQuery}
											onChange={(e) => setSearchQuery(e.target.value)}
											className="max-w-xs"
										/>
										{searchQuery && (
											<button
												className="text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] text-xs"
												onClick={() => setSearchQuery("")}
											>
												Limpar
											</button>
										)}
										{searchQuery && (
											<span className="text-caption text-[var(--color-text-secondary)]">
												{visibleItems.length} resultado(s)
											</span>
										)}
									</div>
									{/* Filtros */}
									<div className="flex min-w-0 shrink-0 items-center gap-1.5 overflow-x-auto pb-1 [scrollbar-width:thin]">
										<ButtonGroup ariaLabel="Filtrar trabalho" className="w-max max-w-none flex-nowrap sm:w-auto sm:max-w-full sm:flex-wrap">
											{([
												{ key: "all", label: "Todos" },
												{ key: "attention", label: "Atenção" },
												{ key: "running", label: "Rodando" },
												{ key: "queued", label: "Fila" },
												{ key: "done", label: "Concluído" },
											] as const).map(({ key, label }) => (
												<ButtonGroupItem
													key={key}
													selected={filter === key}
													onClick={() => {}}
												>
													{label}
												</ButtonGroupItem>
											))}
										</ButtonGroup>
									</div>
				{visibleItems.length === 0 ? (
				<div className="app-board-filter-empty flex min-h-[16rem] flex-1 flex-col items-center justify-center gap-3 rounded-[var(--radius-lg)] border border-dashed border-[var(--color-border)] p-6 text-center">
					<div className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--color-bg-sunken)] text-[var(--color-text-secondary)]">
						<Icon
							name={
								filter === "attention"
									? "shield"
									: filter === "running"
										? "cpu"
										: filter === "done"
											? "check-circle"
											: "circle"
							}
							size={18}
						/>
					</div>
					<div className="grid max-w-sm gap-1">
						<p className="text-body-sm font-semibold text-[var(--color-text-primary)]">
							{emptyState.title}
						</p>
						<p className="text-caption leading-snug text-[var(--color-text-secondary)]">
							{emptyState.description}
						</p>
					</div>
				</div>
			) : (
				<div className="flex min-w-0 gap-4 pb-2 [scrollbar-width:thin]">
					{stageCols.map(renderColumn)}
					{unplacedItems.length > 0 && (
						<section aria-label="Sem coluna" className="w-[18rem] min-w-[18rem] space-y-2">
							<h2 className="px-1 text-xs font-semibold">Sem coluna</h2>
							<div className="app-board-dropzone flex flex-col gap-2 p-2">
								{unplacedItems.map((item) => {
									const migration = item.workflowMigrationHistory?.at(-1);
									return (
										<button
											key={item.id}
											type="button"
											className="app-board-card w-full rounded border p-3 text-left text-sm"
											onClick={() => onSelectItem(item.id)}
										>
											<span className="block font-semibold">{item.id} · {item.description}</span>
											<span className="block text-caption">Estágio: {item.stage}</span>
											{migration && (
												<span className="block text-caption">
													Última migração: {migration.fromStageId} → {migration.toStageId}
												</span>
											)}
										</button>
									);
								})}
							</div>
						</section>
					)}
				</div>
			)}
			{onAddItem && (
				<div className="flex justify-center">
					<Button variant="secondary" size="sm" onClick={onAddItem}>
						<Icon name="plus" size={14} />
						Adicionar item
					</Button>
				</div>
			)}
	{/* Scroll indicator */}
	<div className="flex justify-center py-1 opacity-50 hover:opacity-100 transition-opacity">
		<span className="text-[var(--color-text-secondary)] text-xs">
			← Arraste ou use scroll horizontal →
		</span>
	</div>
		</div>
	);
}
