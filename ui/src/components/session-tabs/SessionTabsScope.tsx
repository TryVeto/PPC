import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPath, UNSAFE_NavigationContext, useLocation, useNavigationType, type Navigator, type To } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import type { Channel } from "@paperclipai/shared";
import { useResolvedViewerId } from "@/hooks/useResolvedViewerId";
import { hasBlockingShortcutDialog } from "@/lib/keyboardShortcuts";
import { matchSessionStripPath, sessionStripHref } from "@/lib/session-strip-url";
import { OPEN_PLACE_PICKER, SessionTabsContext } from "./SessionTabsContext";
import {
  activeTab, closePlace, currentEntry, isCompanyPlace, loadTabs, navigatePlace, openPlace,
  placeKey, reorderPlace, reopenPlace, saveTabs, tabsStorageKey, traversePlace,
  type SessionTabsState,
} from "./session-tabs-state";

export function SessionTabsScope({ companyId, prefix, children }: { companyId: string; prefix: string; children: ReactNode }) {
  const { userId, loaded } = useResolvedViewerId();
  // Wait for identity before reading a saved workspace. When sign-in is
  // unavailable, the tab session still works for this page load.
  if (!loaded && !userId) return children;
  const storageKey = userId ? tabsStorageKey(userId, companyId) : null;
  return <SessionTabsRouter key={storageKey ?? companyId} companyId={companyId} userId={userId} prefix={prefix} storageKey={storageKey}>
    {children}
  </SessionTabsRouter>;
}

function SessionTabsRouter({ children, companyId, userId, prefix, storageKey }: {
  children: ReactNode; companyId: string; userId: string | null; prefix: string; storageKey: string | null;
}) {
  const navigation = useContext(UNSAFE_NavigationContext);
  const browser = navigation.navigator;
  const location = useLocation();
  const navigationType = useNavigationType();
  const queryClient = useQueryClient();
  const keyFor = useCallback((url: string) => {
    const key = placeKey(url);
    if (key !== `/${prefix.toUpperCase()}/channels`) return key;
    const channels = queryClient.getQueryData<Channel[]>(["channels", "list", companyId]);
    const joined = channels?.filter((channel) => channel.joined && channel.companyId === companyId);
    const primary = joined?.find((channel) => channel.name === "general") ?? joined?.[0];
    return primary ? key + "/c/" + primary.id : key;
  }, [companyId, prefix, queryClient]);
  const [state, setState] = useState(() => loadTabs(storageKey, prefix, { url: createPath(location), state: location.state }, keyFor));
  const current = useRef(state);
  const browserIndex = useRef<number | undefined>(window.history.state?.idx);
  const initialIndex = useRef(browserIndex.current);
  const returnToIndex = useRef<number | null>(null);
  const focusFrame = useRef<number | undefined>(undefined);
  const fallback = useMemo(() => ({ url: `/${prefix}/channels` }), [prefix]);

  const commit = useCallback((next: SessionTabsState, options?: { push?: boolean; focus?: boolean; force?: boolean }) => {
    const previous = current.current;
    const entry = currentEntry(activeTab(next));
    if (next !== previous) {
      current.current = next;
      setState(next);
      saveTabs(storageKey, next);
    }
    const prior = currentEntry(activeTab(previous));
    if (options?.force || prior.url !== entry.url || prior.state !== entry.state) {
      if (options?.push) browser.push(entry.url, entry.state);
      else browser.replace(entry.url, entry.state);
      browserIndex.current = window.history.state?.idx;
    }
    if (options?.focus) {
      if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
      focusFrame.current = requestAnimationFrame(() =>
        document.querySelector<HTMLButtonElement>(`[data-place-tab="${next.active}"]`)?.focus({ preventScroll: true }));
    }
  }, [browser, storageKey]);

  const select = useCallback((id: number, focus = false) => {
    const previous = current.current;
    if (!previous.tabs.some((tab) => tab.id === id)) return;
    commit(id === previous.active ? previous : { ...previous, active: id }, { focus });
  }, [commit]);
  const close = useCallback((id: number, focus = false) =>
    commit(closePlace(current.current, id, fallback), { focus }), [commit, fallback]);
  const reopen = useCallback(() => commit(reopenPlace(current.current, keyFor), { focus: true }), [commit, keyFor]);
  const reorder = useCallback((source: number, target: number) =>
    commit(reorderPlace(current.current, source, target)), [commit]);
  const go = useCallback((delta: number) => commit(traversePlace(current.current, delta)), [commit]);
  const open = useCallback((url: string, label?: string) => {
    if (!isCompanyPlace(url, prefix)) return false;
    const previous = current.current;
    const next = openPlace(previous, { url }, keyFor);
    if (label && next.tabs.length > previous.tabs.length) activeTab(next).label = label;
    commit(next, { focus: true });
    return true;
  }, [prefix, commit, keyFor]);
  const rename = useCallback((id: number, url: string, label: string) => {
    const previous = current.current;
    const tab = previous.tabs.find((item) => item.id === id);
    if (!tab || currentEntry(tab).url !== url || tab.label === label) return;
    commit({ ...previous, tabs: previous.tabs.map((item) => item === tab ? { ...item, label } : item) });
  }, [commit]);

  const navigator = useMemo<Navigator>(() => {
    function navigate(to: To, routeState: unknown, replace: boolean) {
      const url = typeof to === "string" ? to : createPath(to);
      if (!isCompanyPlace(url, prefix)) {
        if (replace) browser.replace(to, routeState);
        else browser.push(to, routeState);
        return;
      }
      const previous = current.current;
      const existing = previous.tabs.find((tab) => tab.id !== previous.active && keyFor(currentEntry(tab).url) === keyFor(url));
      commit(navigatePlace(previous, { url, state: routeState }, replace, keyFor), { push: !replace && !existing });
    }
    return {
      ...browser,
      push: (to, routeState) => navigate(to, routeState, false),
      replace: (to, routeState) => navigate(to, routeState, true),
      go,
    };
  }, [browser, commit, go, keyFor, prefix]);

  useLayoutEffect(() => {
    saveTabs(storageKey, current.current);
    return () => { if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current); };
  }, [storageKey]);

  const restoreUrl = useRef(currentEntry(activeTab(state)).url !== createPath(location) ? createPath(location) : null);
  // A navigation originating above the board layout can still change its URL.
  useLayoutEffect(() => {
    const url = createPath(location);
    const from = browserIndex.current;
    const to: number | undefined = window.history.state?.idx;
    browserIndex.current = to;
    // BrowserRouter reports native Back and Forward as POP. Interpret the
    // browser's direction against the active tab's own history.
    if (navigationType === "POP" && from !== undefined && to !== undefined && from !== to &&
      initialIndex.current !== undefined && to >= initialIndex.current && isCompanyPlace(url, prefix)) {
      if (returnToIndex.current === to) {
        returnToIndex.current = null;
        commit(current.current, { force: true });
        return;
      }
      const next = traversePlace(current.current, Math.sign(to - from));
      if (next === current.current) {
        // Leave native entries available for tabs with history.
        returnToIndex.current = from;
        browser.go(from - to);
        return;
      }
      commit(next, { force: true });
      return;
    }
    if (url === currentEntry(activeTab(current.current)).url) {
      restoreUrl.current = null;
      return;
    }
    if (url === restoreUrl.current) {
      if (createPath(window.location) !== currentEntry(activeTab(current.current)).url) commit(current.current, { force: true });
      return;
    }
    const next = navigatePlace(current.current, { url, state: location.state }, true, keyFor);
    commit(next, { force: currentEntry(activeTab(next)).url !== url });
  }, [browser, location, navigationType, commit, keyFor, prefix]);

  useLayoutEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || hasBlockingShortcutDialog()) return;
      const key = event.key.toLowerCase();
      const previous = current.current;
      let action: (() => void) | undefined;
      if (event.ctrlKey && !event.metaKey && key === "tab") {
        const index = previous.tabs.findIndex((tab) => tab.id === previous.active);
        const next = (index + (event.shiftKey ? -1 : 1) + previous.tabs.length) % previous.tabs.length;
        action = () => select(previous.tabs[next]!.id, true);
      } else if (event.metaKey && !event.ctrlKey) {
        if (key === "t") action = event.shiftKey ? reopen : () => window.dispatchEvent(new Event(OPEN_PLACE_PICKER));
        if (!event.shiftKey && /^[1-9]$/.test(key)) {
          const tab = previous.tabs[Number(key) - 1];
          action = () => { if (tab) select(tab.id, true); };
        }
        if (!event.shiftKey && key === "w") action = () => {
          const strip = document.querySelector("#main-content [data-pane-strip]:not([hidden])");
          const panes = strip?.querySelectorAll<HTMLElement>(":scope > [data-strip-pane]:not([hidden])");
          const focused = panes && [...panes].find((pane) =>
            !pane.dataset.pinned && pane.contains(document.activeElement));
          const closable = panes && [...panes].filter((pane) => !pane.dataset.pinned);
          const pane = focused ?? closable?.find((pane) => pane.dataset.active === "true") ?? closable?.at(-1);
          const button = pane?.querySelector<HTMLButtonElement>('button[data-pane-control][aria-keyshortcuts="Meta+W"]');
          if (button && panes && panes.length > 1) button.click();
          else close(previous.active, true);
        };
        if (!event.shiftKey && (key === "[" || key === "]")) action = () => go(key === "[" ? -1 : 1);
      }
      if (!action) return;
      event.preventDefault();
      if (!event.repeat) action();
    }
    // Pane shortcuts run first. The tab shortcut handles keys the focused pane leaves unclaimed.
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [close, go, reopen, select]);

  const value = useMemo(() => ({ state, companyId, userId, prefix, select, close, reopen, reorder, open, rename, go }),
    [state, companyId, userId, prefix, select, close, reopen, reorder, open, rename, go]);
  const navigationValue = useMemo(() => ({ ...navigation, navigator }), [navigation, navigator]);

  return <SessionTabsContext.Provider value={value}>
    <UNSAFE_NavigationContext.Provider value={navigationValue}>{children}</UNSAFE_NavigationContext.Provider>
  </SessionTabsContext.Provider>;
}

export function openSidebarPlace(event: MouseEvent, open: (url: string) => boolean) {
  const modified = event.button === 1 || (event.button === 0 && event.metaKey);
  if (event.defaultPrevented || !modified || event.shiftKey || event.altKey || event.ctrlKey || !(event.target instanceof Element)) return;
  const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
  if (!anchor?.closest("[data-sidebar-rail], .channels-first-inner-sidebar, [data-sessions-sidebar]")) return;
  if (anchor.origin !== window.location.origin || anchor.download || anchor.target) return;
  const url = new URL(anchor.href);
  const sessionRef = anchor.closest("[data-sessions-sidebar]") && matchSessionStripPath(url.pathname)?.ref;
  if (sessionRef) {
    // List links carry the current strip's composition. Start with one pane.
    url.search = new URL(sessionStripHref(url.search, { ids: [], active: sessionRef }), url).search;
  }
  if (open(createPath(url))) event.preventDefault();
}
