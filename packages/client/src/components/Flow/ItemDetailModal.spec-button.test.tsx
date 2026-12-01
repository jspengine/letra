import { ToastProvider } from "@letra/ui";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ItemDetailModal from "./ItemDetailModal";

// ITEM-5 (spec board-sem-telas-congeladas): "Abrir especificação" leva à tela de
// Conhecimento. Com ela congelada, o App deixa de passar `onOpenSpec` e o botão some.

const workflow = {
	version: "1.0",
	name: "Board",
	createdAt: "2026-11-25T00:00:00.000Z",
	updatedAt: "2026-11-25T00:00:00.000Z",
	stages: [
		{ id: "backlog", name: "Backlog", order: 0, zone: "todo" },
		{ id: "design", name: "Design", order: 1, zone: "doing" },
	],
	items: [],
	tools: [],
};

const item = {
	id: "ITEM-5",
	description: "Esconder telas congeladas",
	stage: "design",
	spec: "board-sem-telas-congeladas",
	createdAt: "2026-11-25T00:00:00.000Z",
};

class FakeEventSource {
	onmessage: unknown = null;
	onerror: unknown = null;
	addEventListener() {}
	removeEventListener() {}
	close() {}
}

function renderModal(onOpenSpec?: () => void) {
	return render(
		<ToastProvider>
			<ItemDetailModal
				item={item as never}
				workflow={workflow as never}
				activeFlow={null}
				specs={[]}
				onClose={vi.fn()}
				onItemMoved={vi.fn()}
				onOpenSpec={onOpenSpec}
			/>
		</ToastProvider>,
	);
}

describe("ItemDetailModal — Abrir especificação (ITEM-5)", () => {
	beforeEach(() => {
		vi.stubGlobal("EventSource", FakeEventSource);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ entries: [], total: 0 }), { status: 200 })),
		);
		HTMLDialogElement.prototype.showModal ??= vi.fn();
		HTMLDialogElement.prototype.close ??= vi.fn();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("does not render the open-spec button when no handler is wired", () => {
		renderModal(undefined);
		expect(screen.queryByRole("button", { name: /Abrir especificação/ })).toBeNull();
	});

	it("renders the open-spec button and calls the handler when it is wired", async () => {
		const onOpenSpec = vi.fn();
		renderModal(onOpenSpec);
		const buttons = screen.getAllByRole("button", { name: /Abrir especificação/ });
		await userEvent.setup().click(buttons[0] as HTMLElement);
		expect(onOpenSpec).toHaveBeenCalledTimes(1);
	});
});
