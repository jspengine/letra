import type { Tab } from "../components/Sidebar/Sidebar";

/**
 * Telas congeladas do MVP (ITEM-5): continuam no código e nos testes, mas
 * não aparecem na navegação nem podem ser alcançadas pela interface.
 * Para reativar uma tela, troque a chave dela para `false`.
 */
export interface FrozenScreens {
	/** Conhecimento e Regras (aba `knowledge`). */
	knowledge: boolean;
	/** Agentes (aba `agents`). */
	agents: boolean;
	/** Aba "Avançado" das configurações do workspace. */
	settingsAdvanced: boolean;
}

export const FROZEN_SCREENS: FrozenScreens = {
	knowledge: true,
	agents: true,
	settingsAdvanced: true,
};

/** Abas principais que dependem de uma chave de congelamento. */
const FROZEN_TAB_KEY: Partial<Record<Tab, keyof FrozenScreens>> = {
	knowledge: "knowledge",
	agents: "agents",
};

export function isTabFrozen(tab: Tab, frozen: FrozenScreens = FROZEN_SCREENS): boolean {
	const key = FROZEN_TAB_KEY[tab];
	return key !== undefined && frozen[key];
}

/** Guarda do `tab`: uma aba congelada cai no board (`work`). */
export function resolveVisibleTab(tab: Tab, frozen: FrozenScreens = FROZEN_SCREENS): Tab {
	return isTabFrozen(tab, frozen) ? "work" : tab;
}
