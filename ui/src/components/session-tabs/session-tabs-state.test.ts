// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSessionTabsPreference } from "@/lib/session-tabs-preference";
import {
  activeTab, closePlace, currentEntry, loadTabs, navigatePlace, openPlace,
  reorderPlace, reopenPlace, saveTabs, tabsStorageKey, traversePlace,
} from "./session-tabs-state";

const home = { url: "/FIELD/channels" };
const channel = { url: "/FIELD/channels/c/launch?pane=thread:notes&active=thread:notes" };
const inbox = { url: "/FIELD/inbox/mine" };
const scope = tabsStorageKey("sebastian", "fieldwork");
const initial = () => loadTabs(null, "FIELD", home);

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("session tabs", () => {
  it("opens independently and focuses an existing channel with its pane URL intact", () => {
    const state = openPlace(openPlace(initial(), channel), inbox);
    const existing = openPlace(state, { url: "/FIELD/channels/c/launch" });
    expect(existing.tabs).toBe(state.tabs);
    expect(currentEntry(activeTab(existing))).toEqual(channel);
    expect(currentEntry(activeTab(navigatePlace(state, { url: "/FIELD/channels/c/launch" }, false)))).toEqual(channel);
  });

  it("closes an active or background tab and reopens the last closed place", () => {
    const state = openPlace(openPlace(initial(), channel), inbox);
    const withoutChannel = closePlace(state, state.tabs[1]!.id, home);
    expect(withoutChannel.active).toBe(state.active);
    const withoutInbox = closePlace(withoutChannel, state.active, home);
    expect(currentEntry(activeTab(withoutInbox))).toEqual(home);
    expect(currentEntry(activeTab(reopenPlace(withoutInbox)))).toEqual(inbox);
  });

  it("reorders without changing the active place and restores order and URLs after reload", () => {
    const state = openPlace(openPlace(initial(), channel), inbox);
    const ordered = reorderPlace(state, state.active, state.tabs[0]!.id);
    expect(ordered.active).toBe(state.active);
    expect(ordered.tabs.map(currentEntry)).toEqual([inbox, home, channel]);
    saveTabs(scope, ordered);
    const restored = loadTabs(scope, "FIELD", inbox);
    expect(restored.tabs.map(currentEntry)).toEqual([inbox, home, channel]);
    expect(currentEntry(activeTab(restored))).toEqual(inbox);
    expect(currentEntry(activeTab(loadTabs(scope, "FIELD", home)))).toEqual(inbox);
    expect(loadTabs(tabsStorageKey("other", "fieldwork"), "FIELD", home).tabs).toHaveLength(1);
    expect(loadTabs(tabsStorageKey("sebastian", "elsewhere"), "ELSE", { url: "/ELSE/channels" }).tabs).toHaveLength(1);
  });

  it("falls back to Channels when the last tab closes", () => {
    const state = loadTabs(null, "FIELD", inbox);
    const closed = closePlace(state, state.active, home);
    expect(closed.tabs).toHaveLength(1);
    expect(currentEntry(activeTab(closed))).toEqual(home);
    expect(currentEntry(activeTab(reopenPlace(closed)))).toEqual(inbox);
  });

  it("traverses each tab's history independently and drops its forward history on a new navigation", () => {
    const first = navigatePlace(initial(), channel, false);
    const second = navigatePlace(openPlace(first, inbox), { url: "/FIELD/inbox/closed" }, false);
    const secondBack = traversePlace(second, -1);
    expect(currentEntry(activeTab(secondBack))).toEqual(inbox);
    expect(currentEntry(secondBack.tabs[0]!)).toEqual(channel);
    const firstBack = traversePlace({ ...secondBack, active: first.active }, -1);
    expect(currentEntry(activeTab(firstBack))).toEqual(home);
    const firstNext = navigatePlace(firstBack, { url: "/FIELD/routines" }, false);
    expect(traversePlace(firstNext, 1)).toBe(firstNext);
    expect(currentEntry(activeTab(traversePlace({ ...firstNext, active: second.active }, 1))).url).toBe("/FIELD/inbox/closed");
  });

  it("starts disabled and continues without storage access", () => {
    expect(readSessionTabsPreference()).toBe(false);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Storage denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage denied"); });
    expect(readSessionTabsPreference()).toBe(false);
    const state = openPlace(loadTabs(scope, "FIELD", home), channel);
    expect(() => saveTabs(scope, state)).not.toThrow();
    expect(currentEntry(activeTab(state))).toEqual(channel);
  });
});
