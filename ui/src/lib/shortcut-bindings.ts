import { useSyncExternalStore } from "react";
import { NAV_SHORTCUTS, type NavShortcutId } from "./nav-shortcuts";
import {
  bindingFromEvent,
  matchesBinding,
  readShortcutOverrides,
  subscribeShortcutOverrides,
  writeShortcutOverrides,
  type ShortcutOverrides,
} from "./shortcut-overrides";

/**
 * The shortcuts a person can set on Settings › Shortcuts. Global actions take
 * any key or key combination; go-to destinations take the one letter pressed
 * after G. Overrides live per browser (see shortcut-overrides.ts).
 */

export type GlobalShortcutId = "search" | "showShortcuts" | "newTask" | "toggleSidebar" | "togglePanel";

export interface RebindableShortcut {
  id: string;
  label: string;
  section: "global" | "goto";
  /** Defaults; the first is the one shown. New task answers to both N and C. */
  defaults: readonly string[];
}

export const GLOBAL_SHORTCUTS: readonly (RebindableShortcut & { id: GlobalShortcutId })[] = [
  { id: "search", label: "Search current page or quick search", section: "global", defaults: ["/"] },
  { id: "newTask", label: "New task", section: "global", defaults: ["n", "c"] },
  { id: "toggleSidebar", label: "Collapse or expand sidebar", section: "global", defaults: ["["] },
  { id: "togglePanel", label: "Toggle panel", section: "global", defaults: ["]"] },
  { id: "showShortcuts", label: "Show keyboard shortcuts", section: "global", defaults: ["?"] },
];

export const GO_TO_PREFIX = "g";

export function goToShortcutId(id: NavShortcutId): string {
  return `goto.${id}`;
}

export const GO_TO_SHORTCUTS: readonly RebindableShortcut[] = NAV_SHORTCUTS.map((shortcut) => ({
  id: goToShortcutId(shortcut.id),
  label: shortcut.label,
  section: "goto" as const,
  defaults: [shortcut.key],
}));

const ALL = new Map<string, RebindableShortcut>([...GLOBAL_SHORTCUTS, ...GO_TO_SHORTCUTS].map((s) => [s.id, s]));

/** Keys that keep fixed meanings and can't be taken by a global shortcut. */
const RESERVED_GLOBAL = new Set(["g", "Escape", "Enter", "Tab", "Shift+Tab", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Mod+k", "Mod+Shift+f", "Mod+\\", "Mod+t", "Mod+w", "Mod+j", "Mod+[", "Mod+]", "Mod+.", "q", "Shift+q", "Alt+Space", "Alt+Shift+r", "Mod+c", "Mod+v", "Mod+x", "Mod+z", "Mod+a"]);
/** Keys that already mean something after G on the task page. */
const RESERVED_GO_TO = new Set(["g", "c"]);

export function bindingsFor(id: string, overrides: ShortcutOverrides = readShortcutOverrides()): readonly string[] {
  const override = overrides[id];
  if (override) return [override];
  return ALL.get(id)?.defaults ?? [];
}

export function isShortcutOverridden(id: string, overrides: ShortcutOverrides = readShortcutOverrides()): boolean {
  return Boolean(overrides[id]);
}

/** The global action a key press triggers under the current bindings. */
export function globalShortcutForEvent(event: KeyboardEvent): GlobalShortcutId | null {
  const overrides = readShortcutOverrides();
  for (const shortcut of GLOBAL_SHORTCUTS) {
    if (bindingsFor(shortcut.id, overrides).some((binding) => matchesBinding(event, binding))) return shortcut.id;
  }
  return null;
}

export type BindingCheck =
  | { ok: true; binding: string }
  | { ok: false; reason: string };

/** Whether a recorded key press can become this shortcut's binding. */
export function checkBinding(id: string, event: KeyboardEvent): BindingCheck {
  const shortcut = ALL.get(id);
  const binding = bindingFromEvent(event);
  if (!shortcut || !binding) return { ok: false, reason: "Press a key." };
  const overrides = readShortcutOverrides();
  if (shortcut.section === "goto") {
    if (!/^[a-z0-9]$/.test(binding)) return { ok: false, reason: "Go-to shortcuts take a single letter or number, pressed after G." };
    if (RESERVED_GO_TO.has(binding)) return { ok: false, reason: `G then ${binding.toUpperCase()} is already used on the task page.` };
    const clash = GO_TO_SHORTCUTS.find((other) => other.id !== id && bindingsFor(other.id, overrides).includes(binding));
    if (clash) return { ok: false, reason: `G then ${binding.toUpperCase()} already goes to ${clash.label}.` };
    return { ok: true, binding };
  }
  if (RESERVED_GLOBAL.has(binding)) return { ok: false, reason: "That key is reserved. Try another." };
  const clash = GLOBAL_SHORTCUTS.find((other) => other.id !== id && bindingsFor(other.id, overrides).includes(binding));
  if (clash) return { ok: false, reason: `That key already does “${clash.label}”.` };
  return { ok: true, binding };
}

export function setShortcutBinding(id: string, binding: string) {
  const overrides = { ...readShortcutOverrides() };
  const shortcut = ALL.get(id);
  if (!shortcut) return;
  if (shortcut.defaults.length === 1 && shortcut.defaults[0] === binding) delete overrides[id];
  else overrides[id] = binding;
  writeShortcutOverrides(overrides);
}

export function resetShortcutBinding(id: string) {
  const overrides = { ...readShortcutOverrides() };
  delete overrides[id];
  writeShortcutOverrides(overrides);
}

export function resetAllShortcutBindings() {
  writeShortcutOverrides({});
}

/** Re-renders when any shortcut is set or reset, here or in another tab. */
export function useShortcutOverrides(): ShortcutOverrides {
  return useSyncExternalStore(subscribeShortcutOverrides, readShortcutOverrides, readShortcutOverrides);
}
