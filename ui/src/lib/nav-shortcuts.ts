/**
 * Go-to shortcuts for the primary navigation: press G, then a letter.
 *
 * One registry feeds the sidebar hints, the rail tooltips, the command
 * palette, the shortcuts cheatsheet and the global keyboard handler, so a
 * hint can never disagree with the key that actually fires.
 */
import { bindingKeycaps, isApplePlatform, readShortcutOverrides } from "./shortcut-overrides";
export type NavShortcutId =
  | "home"
  | "inbox"
  | "tasks"
  | "projects"
  | "loops"
  | "overview"
  | "files"
  | "chats"
  | "agents"
  | "settings";

export interface NavShortcut {
  id: NavShortcutId;
  /** The letter pressed after G, lowercase. */
  key: string;
  /** The nav label, as the sidebar shows it. */
  label: string;
  /** Company-relative path; the router adds the company prefix. */
  path: string;
}

export const NAV_SHORTCUTS: readonly NavShortcut[] = [
  { id: "home", key: "h", label: "Dashboard", path: "/dashboard" },
  { id: "inbox", key: "i", label: "Inbox", path: "/inbox" },
  { id: "tasks", key: "t", label: "Tasks", path: "/issues" },
  { id: "projects", key: "b", label: "Projects", path: "/projects" },
  { id: "loops", key: "l", label: "Loops", path: "/routines" },
  { id: "overview", key: "a", label: "Overview", path: "/overview" },
  { id: "files", key: "f", label: "Files", path: "/artifacts" },
  { id: "chats", key: "m", label: "Chat", path: "/chats" },
  { id: "agents", key: "e", label: "Agents", path: "/agents" },
  { id: "settings", key: "s", label: "Settings", path: "/company/settings" },
];

const BY_ID = new Map(NAV_SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

export function getNavShortcut(id: NavShortcutId): NavShortcut {
  return BY_ID.get(id)!;
}

/** The letter after G for this destination, honouring Settings › Shortcuts. */
export function navShortcutKey(id: NavShortcutId): string {
  return readShortcutOverrides()[`goto.${id}`] ?? getNavShortcut(id).key;
}

export function findNavShortcutByKey(key: string): NavShortcut | undefined {
  const wanted = key.toLowerCase();
  return NAV_SHORTCUTS.find((shortcut) => navShortcutKey(shortcut.id) === wanted);
}

/** Keycaps for a go-to shortcut, e.g. ["G", "I"]. */
export function navShortcutKeys(id: NavShortcutId): string[] {
  return ["G", navShortcutKey(id).toUpperCase()];
}

/**
 * Where a go-to shortcut lands. Home follows the sidebar: with the
 * Responsibilities experiment on, that page is the dashboard.
 */
export function resolveNavShortcutPath(
  id: NavShortcutId,
  options: { responsibilitiesHome?: boolean } = {},
): string {
  if (id === "home" && options.responsibilitiesHome) return "/responsibilities";
  return getNavShortcut(id).path;
}

/** The label for the platform's command modifier: ⌘ on Apple, Ctrl elsewhere. */
export function modKeyLabel(): string {
  return isApplePlatform() ? "⌘" : "Ctrl";
}

/** Bare-key shortcuts shown on buttons (the defaults). */
export const NEW_TASK_KEYS = ["N"] as const;
export const SIDEBAR_TOGGLE_KEYS = ["["] as const;

/** Keycaps for New task, honouring Settings › Shortcuts. */
export function newTaskKeys(): string[] {
  const override = readShortcutOverrides().newTask;
  return override ? bindingKeycaps(override) : [...NEW_TASK_KEYS];
}

/** Keycaps for the sidebar toggle, honouring Settings › Shortcuts. */
export function sidebarToggleKeys(): string[] {
  const override = readShortcutOverrides().toggleSidebar;
  return override ? bindingKeycaps(override) : [...SIDEBAR_TOGGLE_KEYS];
}

export function commandMenuKeys(): string[] {
  return [modKeyLabel(), "K"];
}
