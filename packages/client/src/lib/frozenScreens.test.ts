import { describe, expect, it } from "vitest";
import type { Tab } from "../components/Sidebar/Sidebar";
import { FROZEN_SCREENS, isTabFrozen, resolveVisibleTab, type FrozenScreens } from "./frozenScreens";

const ALL_FROZEN: FrozenScreens = { knowledge: true, agents: true, settingsAdvanced: true };

describe("frozenScreens", () => {
	it("ships with the three frozen screens enabled", () => {
		expect(FROZEN_SCREENS).toEqual(ALL_FROZEN);
	});

	it.each<Tab>(["knowledge", "agents"])(
		"falls back to the board when the frozen %s tab is requested",
		(tab) => {
			expect(resolveVisibleTab(tab, ALL_FROZEN)).toBe("work");
		},
	);

	it.each<Tab>(["supervision", "work", "activity", "settings"])(
		"keeps the active %s tab untouched",
		(tab) => {
			expect(resolveVisibleTab(tab, ALL_FROZEN)).toBe(tab);
		},
	);

	it("reactivates each screen on its own key", () => {
		const knowledgeOn = { ...ALL_FROZEN, knowledge: false };
		expect(isTabFrozen("knowledge", knowledgeOn)).toBe(false);
		expect(isTabFrozen("agents", knowledgeOn)).toBe(true);
		expect(resolveVisibleTab("knowledge", knowledgeOn)).toBe("knowledge");
		expect(resolveVisibleTab("agents", knowledgeOn)).toBe("work");

		const agentsOn = { ...ALL_FROZEN, agents: false };
		expect(isTabFrozen("agents", agentsOn)).toBe(false);
		expect(isTabFrozen("knowledge", agentsOn)).toBe(true);
		expect(resolveVisibleTab("agents", agentsOn)).toBe("agents");
	});

	it("does not tie the settings advanced key to any primary tab", () => {
		const advancedOn = { ...ALL_FROZEN, settingsAdvanced: false };
		expect(isTabFrozen("knowledge", advancedOn)).toBe(true);
		expect(isTabFrozen("agents", advancedOn)).toBe(true);
	});
});
