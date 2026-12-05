import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { Issue } from "@paperclipai/shared";
import { PaneStrip } from "@/components/pane-strip/PaneStrip";
import { useSidebar } from "@/context/SidebarContext";
import { sessionsLocationState, type useSessions } from "@/hooks/useSessions";
import { hasBlockingShortcutDialog } from "@/lib/keyboardShortcuts";
import { useLocation, useNavigate } from "@/lib/router";
import {
  closeSessionStripPane, isSessionDraft, matchSessionStripPath, newSessionDraftId, openSessionStripPane,
  readSessionStrip, sessionStripHref, sessionStripRowHref, type SessionStripState,
} from "@/lib/session-strip-url";
import { FreshSessionPane, SessionPaneLoading, SessionTaskDetail } from "./SessionPanes";
import { SessionsBoard, SessionsList, SessionsListHeader, SessionsNav, SessionsSidebarContent } from "./SessionsBrowser";

export function SessionPaneStrip({ routeRef, state }: { routeRef: string | null; state: ReturnType<typeof useSessions> }) {
  const { isMobile } = useSidebar();
  const location = useLocation();
  const navigate = useNavigate();
  const listRef = useRef<HTMLDivElement>(null);
  const restoreListFocus = useRef(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const byRef = useMemo(() => {
    const map = new Map<string, Issue>();
    for (const rows of [state.sessions, state.visible]) {
      for (const issue of rows) {
        map.set(issue.id.toLowerCase(), issue);
        if (issue.identifier) map.set(issue.identifier.toLowerCase(), issue);
      }
    }
    return map;
  }, [state.sessions, state.visible]);
  const search = location.search;
  const open = useMemo(
    () => readSessionStrip(search, routeRef, (id) => byRef.get(id.toLowerCase())?.identifier ?? id),
    [search, routeRef, byRef],
  );
  const active = open.active ?? (isMobile ? null : open.ids.at(-1) ?? null);
  const current = { ...open, active };
  const showBoard = state.url.view === "board";
  const showMobileList = isMobile && !active;
  const [mountedIds, setMountedIds] = useState<ReadonlySet<string>>(() => new Set());
  const mountPane = useCallback((id: string) => {
    setMountedIds((current) => current.has(id) ? current : new Set([...current, id]));
  }, []);
  useEffect(() => {
    const ids = new Set(open.ids);
    setMountedIds((current) => {
      const stillOpen = [...current].filter((id) => ids.has(id));
      return stillOpen.length === current.size ? current : new Set(stillOpen);
    });
  }, [open]);

  // A cold URL can restore many panes at once. Commit the selected task
  // before starting the other task controllers, then mount one per frame.
  // URL state, pane controls and selection are available throughout.
  const nextBackground = !isMobile && !showBoard && active && (isSessionDraft(active) || mountedIds.has(active))
    ? open.ids.find((id) => !isSessionDraft(id) && id !== active && !mountedIds.has(id))
    : undefined;
  useEffect(() => {
    if (!nextBackground) return;
    const frame = requestAnimationFrame(() => mountPane(nextBackground));
    return () => cancelAnimationFrame(frame);
  }, [nextBackground, mountPane]);

  useLayoutEffect(() => {
    if (!active && restoreListFocus.current) {
      restoreListFocus.current = false;
      listRef.current?.focus({ preventScroll: true });
    }
  }, [active]);

  function go(next: SessionStripState, replace = false) {
    if (!next.active) restoreListFocus.current = true;
    navigate(sessionStripHref(search, next), { replace, state: sessionsLocationState(search) });
  }
  const rowHref = sessionStripRowHref(search, open.ids);
  function href(issue: Pick<Issue, "identifier" | "id">) {
    const id = issue.identifier ?? issue.id;
    if (!showBoard && active === id && routeRef === id) return `${location.pathname}${search}${location.hash}`;
    return rowHref(id);
  }

  function focusOpenSession(event: MouseEvent<HTMLDivElement>) {
    if (showBoard || !active || event.button !== 0 || event.metaKey || event.ctrlKey
      || event.altKey || event.shiftKey || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[aria-current="page"]');
    if (!link || link.href !== window.location.href) return;
    event.preventDefault();
    setFocusRequest((request) => request + 1);
  }
  const onNewPane = () => go(openSessionStripPane(current, newSessionDraftId()));

  useEffect(() => {
    if (isMobile) return;
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.metaKey === event.ctrlKey ||
        event.altKey || event.shiftKey || event.key.toLowerCase() !== "t" || hasBlockingShortcutDialog()) return;
      event.preventDefault();
      if (!event.repeat) onNewPane();
    }
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [isMobile, onNewPane]);

  return (
    <div data-channels-first="true" data-session-strip-page="" className="flex min-h-0 min-w-0 flex-1">
      {!isMobile && (
        <div ref={listRef} tabIndex={-1} aria-label="Sessions list" data-sessions-sidebar="" className="min-h-0 shrink-0" onClickCapture={focusOpenSession}>
          <SessionsSidebarContent state={state} tiled={open.ids.length > 1} sessionHref={href} onNewPane={onNewPane} />
        </div>
      )}
      {showBoard && (
        <div ref={isMobile ? listRef : undefined} tabIndex={isMobile ? -1 : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SessionsListHeader state={state} onNewPane={onNewPane} />
          <SessionsBoard state={state} sessionHref={href} />
        </div>
      )}
      {showMobileList && !showBoard && (
        <div ref={listRef} tabIndex={-1} aria-label="Sessions list" className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <SessionsListHeader state={state} onNewPane={onNewPane} />
          <SessionsList state={state} sessionHref={href} />
          <details className="mx-4 mt-2 rounded-lg border border-border">
            <summary className="cursor-pointer px-3 py-2 text-(length:--text-compact) font-medium">Filters</summary>
            <SessionsNav state={state} />
          </details>
        </div>
      )}
      {!showBoard && (
        open.ids.length === 0
          ? !showMobileList && <div className="flex flex-1 items-center justify-center text-(length:--channels-first-type-body) text-(--channels-first-secondary)">Select a session</div>
          : <PaneStrip
              label="Session panes"
              hidden={showMobileList}
              focusRequest={focusRequest}
              mobile={isMobile}
              activeId={active}
              onSelect={(id, options) => go({ ...current, active: id }, options?.fromFocus)}
              onClose={(id) => go(closeSessionStripPane(current, id))}
              onBack={() => go({ ...current, active: null })}
              panes={open.ids.map((id) => {
                const draft = isSessionDraft(id);
                return {
                  id,
                  kind: "session",
                  label: draft ? "New session" : `Session ${id}`,
                  content: draft
                    ? <FreshSessionPane pane={{ id, ref: null, fresh: true }} state={state} focused={id === active}
                        onStarted={(ref) => {
                          // A send can finish after the user changes panes. Merge
                          // its result against the current entry, if still open.
                          const url = new URL(window.location.href);
                          const route = matchSessionStripPath(url.pathname);
                          if (!route || route.base !== matchSessionStripPath(location.pathname)?.base) return;
                          const latest = readSessionStrip(url.search, route.ref);
                          if (!latest.ids.includes(id)) return;
                          const ids = [...new Set(latest.ids.map((paneId) => paneId === id ? ref : paneId))];
                          navigate(sessionStripHref(url.search, { ids, active: latest.active === id ? ref : latest.active }),
                            { replace: true, state: sessionsLocationState(url.search) });
                        }} />
                    : id === active || mountedIds.has(id)
                      ? <SessionTaskDetail issueRef={id} paneActive={id === active} onMounted={mountPane} />
                      : <SessionPaneLoading />,
                };
              })}
            />
      )}
    </div>
  );
}
