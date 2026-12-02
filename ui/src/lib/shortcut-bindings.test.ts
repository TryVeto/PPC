// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  bindingsFor,
  checkBinding,
  globalShortcutForEvent,
  resetAllShortcutBindings,
  resetShortcutBinding,
  setShortcutBinding,
} from "./shortcut-bindings";
import { findNavShortcutByKey, navShortcutKeys, newTaskKeys } from "./nav-shortcuts";
import { SHORTCUT_OVERRIDES_STORAGE_KEY, bindingFromEvent, bindingKeycaps, resetShortcutOverridesCacheForTests } from "./shortcut-overrides";

function key(k: string, mods: Partial<Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">> = {}) {
  return new KeyboardEvent("keydown", { key: k, ...mods });
}

describe("shortcut bindings", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetShortcutOverridesCacheForTests();
  });

  it("matches the defaults, including both N and C for a new task", () => {
    expect(globalShortcutForEvent(key("/"))).toBe("search");
    expect(globalShortcutForEvent(key("?", { shiftKey: true }))).toBe("showShortcuts");
    expect(globalShortcutForEvent(key("n"))).toBe("newTask");
    expect(globalShortcutForEvent(key("c"))).toBe("newTask");
    expect(globalShortcutForEvent(key("n", { metaKey: true }))).toBeNull();
    expect(globalShortcutForEvent(key("x"))).toBeNull();
  });

  it("records a key press as a binding and shows it as keycaps", () => {
    expect(bindingFromEvent(key("Shift"))).toBeNull();
    expect(bindingFromEvent(key("N", { shiftKey: true }))).toBe("Shift+n");
    expect(bindingFromEvent(key("?", { shiftKey: true }))).toBe("?");
    expect(bindingFromEvent(key("+"))).toBe("Plus");
    expect(bindingKeycaps("Alt+Shift+n").slice(-2)).toEqual(["⇧", "N"]);
    expect(bindingKeycaps("Plus")).toEqual(["+"]);
  });

  it("rebinds a global shortcut, saves it in this browser, and resets it", () => {
    const check = checkBinding("newTask", key("t"));
    expect(check).toEqual({ ok: true, binding: "t" });
    setShortcutBinding("newTask", "t");
    expect(JSON.parse(window.localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)!)).toEqual({ newTask: "t" });
    expect(globalShortcutForEvent(key("t"))).toBe("newTask");
    expect(globalShortcutForEvent(key("n"))).toBeNull();
    expect(newTaskKeys()).toEqual(["T"]);
    resetShortcutBinding("newTask");
    expect(bindingsFor("newTask")).toEqual(["n", "c"]);
    expect(window.localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY)).toBeNull();
  });

  it("refuses keys that clash or are reserved", () => {
    expect(checkBinding("search", key("n"))).toMatchObject({ ok: false });
    expect(checkBinding("search", key("g"))).toMatchObject({ ok: false });
    expect(checkBinding("search", key("Escape"))).toMatchObject({ ok: false });
    expect(checkBinding("goto.tasks", key("i"))).toMatchObject({ ok: false, reason: expect.stringContaining("Needs you") });
    expect(checkBinding("goto.tasks", key("c"))).toMatchObject({ ok: false });
    expect(checkBinding("goto.tasks", key("k", { metaKey: true }))).toMatchObject({ ok: false });
  });

  it("moves a go-to destination to a new letter after G", () => {
    setShortcutBinding("goto.tasks", "k");
    expect(findNavShortcutByKey("k")?.id).toBe("tasks");
    expect(findNavShortcutByKey("t")).toBeUndefined();
    expect(navShortcutKeys("tasks")).toEqual(["G", "K"]);
    resetAllShortcutBindings();
    expect(findNavShortcutByKey("t")?.id).toBe("tasks");
  });

  it("ignores a corrupt stored value", () => {
    window.localStorage.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, "{not json");
    resetShortcutOverridesCacheForTests();
    expect(bindingsFor("search")).toEqual(["/"]);
  });
});
