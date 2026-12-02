import { useCallback, useState, useSyncExternalStore } from "react";
import type { NavShortcutId } from "./nav-shortcuts";

export type ChannelsFirstSection = "channels" | "inbox" | "tasks" | "agents" | "loops" | "files" | "settings";

export function channelsFirstSection(segments: readonly string[]): ChannelsFirstSection | null {
  switch (segments[0]?.toLowerCase()) {
    case "channels": case "chats": case "rooms": case "board-chat": case "standup":
      return "channels";
    case "inbox": case "approvals": case "decisions":
      return "inbox";
    case "issues": case "projects":
      return "tasks";
    case "agents": case "org": case "skills":
      return "agents";
    case "routines":
      return "loops";
    case "artifacts": case "wiki":
      return "files";
    case "company": case "apps": case "tools": case "activity": case "audit":
    case "costs": case "budgets": case "runs": case "timeline": case "plugins":
      return "settings";
    default:
      return null;
  }
}

export const channelsFirstShortcutPaths: Partial<Record<NavShortcutId, string>> = {
  home: "/channels",
  inbox: "/inbox/mine",
  overview: "/inbox/mine",
};

const compactSidebarQuery = "(width < 900px)";
function subscribeToCompactSidebar(listener: () => void) {
  const media = window.matchMedia?.(compactSidebarQuery);
  if (!media) return () => {};
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
function isCompactSidebar() {
  return window.matchMedia?.(compactSidebarQuery).matches ?? false;
}

export function useChannelsFirstSidebar(section: ChannelsFirstSection | null) {
  const compact = useSyncExternalStore(subscribeToCompactSidebar, isCompactSidebar, () => false);
  const [choices, setChoices] = useState<Partial<Record<ChannelsFirstSection, boolean>>>({});
  const storageKey = section ? `paperclip:channels-first-sidebar:${section}` : null;
  let stored: string | null = null;
  if (storageKey && typeof window !== "undefined") {
    try { stored = localStorage.getItem(storageKey); } catch { /* Storage can be disabled. */ }
  }
  const collapsed = section ? (choices[section] ?? (stored === null ? compact : stored === "true")) : true;
  const setCollapsed = useCallback((value: boolean) => {
    if (!section || !storageKey) return;
    try { localStorage.setItem(storageKey, String(value)); } catch { /* Preserve the in-memory choice. */ }
    setChoices((previous) => ({ ...previous, [section]: value }));
  }, [section, storageKey]);
  const toggleCollapsed = useCallback(() => setCollapsed(!collapsed), [collapsed, setCollapsed]);

  return { collapsed, setCollapsed, toggleCollapsed };
}
