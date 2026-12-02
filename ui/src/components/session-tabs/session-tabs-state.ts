export type PlaceEntry = { url: string; state?: unknown };
export type PlaceTab = { id: number; entries: PlaceEntry[]; index: number; label?: string };
export type SessionTabsState = { tabs: PlaceTab[]; active: number; closed: PlaceTab[]; nextId: number };

export function placeKey(url: string) {
  const pathname = url.split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
  const [, company, surface, ref, detail] = pathname.split("/");
  const prefix = company?.toUpperCase();
  switch (surface) {
    case "inbox": return `/${prefix}/inbox`;
    case "channels": {
      const section = ref === "threads" && detail ? "t" : ref;
      return `/${prefix}/channels${section ? "/" + section : ""}${detail ? "/" + detail : ""}`;
    }
    case "issues":
    case "sessions":
    case "agents":
    case "chats":
    case "rooms":
      return `/${prefix}/${surface}${ref && !(surface === "agents" && ref === "all") ? "/" + ref.toLowerCase() : ""}`;
    default: return pathname.replace(/^\/[^/]+/, `/${prefix}`);
  }
}

export function currentEntry(tab: PlaceTab) {
  return tab.entries[tab.index]!;
}

export function activeTab(state: SessionTabsState) {
  return state.tabs.find((tab) => tab.id === state.active)!;
}

export function isCompanyPlace(url: string, prefix: string) {
  return url.toUpperCase().startsWith(`/${prefix.toUpperCase()}/`) && !/[\\\u0000-\u0020]/.test(url)
    && !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(url.split(/[?#]/, 1)[0]!);
}

export function tabsStorageKey(userId: string, companyId: string) {
  return `paperclip:session-tabs:${encodeURIComponent(userId)}:${encodeURIComponent(companyId)}`;
}

export function loadTabs(key: string | null, prefix: string, entry: PlaceEntry, keyFor = placeKey): SessionTabsState {
  const state: SessionTabsState = { tabs: [], active: 0, closed: [], nextId: 1 };
  try {
    const saved = key ? JSON.parse(window.localStorage.getItem(key) ?? "null") : null;
    if (Array.isArray(saved?.tabs)) {
      const seen = new Set<string>();
      for (const item of saved.tabs) {
        if (typeof item?.url !== "string" || !isCompanyPlace(item.url, prefix)) continue;
        const identity = keyFor(item.url);
        if (seen.has(identity)) continue;
        seen.add(identity);
        const id = state.nextId++;
        if (saved.active === item.url) state.active = id;
        state.tabs.push({ id, index: 0, entries: [{ url: item.url }], label: typeof item.label === "string" ? item.label : undefined });
      }
    }
  } catch { /* Start with the current URL when storage is unavailable. */ }
  if (entry.url === `/${prefix}/channels` && state.active && currentEntry(activeTab(state)).url !== entry.url) return state;
  const matching = state.tabs.find((tab) => keyFor(currentEntry(tab).url) === keyFor(entry.url));
  if (matching) {
    matching.entries = [entry];
    return { ...state, active: matching.id };
  }
  return openPlace(state, entry, keyFor);
}

export function saveTabs(key: string | null, state: SessionTabsState) {
  if (!key) return;
  try {
    window.localStorage.setItem(key, JSON.stringify({
      active: currentEntry(activeTab(state)).url,
      tabs: state.tabs.map((tab) => ({ url: currentEntry(tab).url, label: tab.label })),
    }));
  } catch { /* Navigation continues without persistence. */ }
}

export function openPlace(state: SessionTabsState, entry: PlaceEntry, keyFor = placeKey): SessionTabsState {
  const match = state.tabs.find((tab) => keyFor(currentEntry(tab).url) === keyFor(entry.url));
  if (match) return match.id === state.active ? state : { ...state, active: match.id };
  return {
    ...state,
    tabs: [...state.tabs, { id: state.nextId, entries: [entry], index: 0 }],
    active: state.nextId,
    nextId: state.nextId + 1,
  };
}

export function navigatePlace(state: SessionTabsState, entry: PlaceEntry, replace: boolean, keyFor = placeKey) {
  const active = activeTab(state);
  const identity = keyFor(entry.url);
  const existing = state.tabs.find((tab) => tab.id !== active.id && keyFor(currentEntry(tab).url) === identity);
  if (existing) return { ...state, active: existing.id };
  if (entry.url === currentEntry(active).url && (entry.state ?? null) === (currentEntry(active).state ?? null)) return state;
  const entries = replace ? active.entries.slice() : active.entries.slice(0, active.index + 1);
  const index = replace ? active.index : active.index + 1;
  entries[index] = entry;
  const label = identity === keyFor(currentEntry(active).url) ? active.label : undefined;
  return { ...state, tabs: state.tabs.map((tab) => tab.id === active.id ? { ...tab, entries, index, label } : tab) };
}

export function traversePlace(state: SessionTabsState, delta: number) {
  const active = activeTab(state);
  const index = active.index + delta;
  if (index < 0 || index >= active.entries.length) return state;
  const identity = placeKey(active.entries[index]!.url);
  // This tab owns its history. When another tab already shows this place,
  // leave the other tab's history intact and show this tab's exact entry.
  return { ...state, tabs: state.tabs.map((tab) => tab.id === active.id ? {
    ...tab, index, label: identity === placeKey(currentEntry(tab).url) ? tab.label : undefined,
  } : tab) };
}

export function closePlace(state: SessionTabsState, id: number, fallback: PlaceEntry): SessionTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return state;
  const closed = [...state.closed, state.tabs[index]!];
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (!tabs.length) return openPlace({ ...state, tabs, closed }, fallback);
  return { ...state, tabs, closed, active: id === state.active ? tabs[Math.min(index, tabs.length - 1)]!.id : state.active };
}

export function reopenPlace(state: SessionTabsState, keyFor = placeKey): SessionTabsState {
  const closed = state.closed.at(-1);
  if (!closed) return state;
  const next = { ...state, closed: state.closed.slice(0, -1) };
  const match = state.tabs.find((tab) => keyFor(currentEntry(tab).url) === keyFor(currentEntry(closed).url));
  return match ? { ...next, active: match.id } : { ...next, tabs: [...next.tabs, closed], active: closed.id };
}

export function reorderPlace(state: SessionTabsState, source: number, target: number): SessionTabsState {
  const from = state.tabs.findIndex((tab) => tab.id === source);
  const to = state.tabs.findIndex((tab) => tab.id === target);
  if (from < 0 || to < 0 || from === to) return state;
  const tabs = state.tabs.slice();
  tabs.splice(to, 0, tabs.splice(from, 1)[0]!);
  return { ...state, tabs };
}
