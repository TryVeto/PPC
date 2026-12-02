import { useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { MessageSquare, PanelRight } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { useLocation, useNavigate, useSearchParams } from "@/lib/router";
import { modKeyLabel } from "@/lib/nav-shortcuts";
import { hasBlockingShortcutDialog, isKeyboardShortcutTextInputTarget } from "@/lib/keyboardShortcuts";
import { useSidebar } from "@/context/SidebarContext";
import { PaneStrip, type StripPane } from "@/components/pane-strip/PaneStrip";
import { channelPaneFromLink, channelPaneKey, readChannelPanes, writeChannelPanes, type ChannelPane } from "./channel-pane-route";
import { OpenChannelPaneContext } from "./ChannelPaneContext";
import "./channel-workspace.css";

const compactQuery = "(width < 1280px)";
function subscribe(listener: () => void) {
  const query = window.matchMedia(compactQuery);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export function ChannelWorkspace({ sidebar, conversation, label, companyPrefix, paneContent, work }: {
  sidebar: ReactNode;
  conversation: ReactNode;
  label: string;
  companyPrefix: string;
  paneContent: (pane: ChannelPane, active: boolean, close: () => void) => ReactNode;
  work: (activePane: ChannelPane | undefined, open: (pane: ChannelPane) => void) => ReactNode;
}) {
  const { isMobile } = useSidebar();
  const compact = useSyncExternalStore(subscribe, () => window.matchMedia(compactQuery).matches, () => false);
  const [visibility, setVisibility] = useState<{ compact: boolean; open: boolean }>();
  const showWork = visibility?.compact === compact ? visibility.open : !compact;
  const toggleWork = () => setVisibility({ compact, open: !showWork });
  const client = useQueryClient();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { panes, active } = readChannelPanes(search);
  const [focusRequest, setFocusRequest] = useState(0);
  const toggle = useRef<HTMLButtonElement>(null);
  const workRef = useRef<HTMLElement>(null);
  const restoreWorkFocus = useRef(false);
  const openWorkFocus = useRef(false);

  useLayoutEffect(() => {
    if (showWork && openWorkFocus.current) workRef.current?.focus({ preventScroll: true });
    if (!showWork && restoreWorkFocus.current) toggle.current?.focus({ preventScroll: true });
    openWorkFocus.current = false;
    restoreWorkFocus.current = false;
  }, [showWork]);

  function switchWork(focus = false) {
    restoreWorkFocus.current = Boolean(showWork && workRef.current?.contains(document.activeElement));
    openWorkFocus.current = focus && !showWork;
    toggleWork();
  }

  useLayoutEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.key !== "." ||
        event.metaKey === event.ctrlKey || event.altKey || event.shiftKey ||
        isKeyboardShortcutTextInputTarget(event.target) || hasBlockingShortcutDialog()) return;
      event.preventDefault();
      switchWork(true);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [compact, showWork]);

  function update(next: Map<string, ChannelPane>, selected: string, replace = false) {
    const query = writeChannelPanes(search, next, selected).toString();
    navigate({ pathname: location.pathname, search: query ? `?${query}` : "", hash: location.hash },
      { replace, state: location.state, preventScrollReset: true });
  }

  function open(request: ChannelPane) {
    const core = request.kind === "task" || request.kind === "session"
      ? client.getQueryData<Issue>([...queryKeys.issues.detail(request.ref), "core"]) : undefined;
    const alternate = core?.identifier && core.identifier !== request.ref ? core.identifier : core?.id;
    const alias = alternate ? { ...request, ref: alternate } : undefined;
    const pane = alias && panes.has(channelPaneKey(alias)) ? alias : request;
    const key = channelPaneKey(pane);
    const previous = panes.get(key);
    if (key === active && (!pane.detail || previous?.detail === pane.detail)) {
      setFocusRequest((value) => value + 1);
    } else {
      // Preserve an already open pane's deep link when a row merely focuses it.
      update(new Map(panes).set(key, pane.detail || !previous ? pane : previous), key);
    }
    if (compact && showWork) toggleWork();
  }

  function close(key: string) {
    const ordered = ["conversation", ...panes.keys()];
    const next = new Map(panes);
    next.delete(key);
    update(next, key === active ? ordered[Math.max(0, ordered.indexOf(key) - 1)]! : active);
  }

  function intercept(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey ||
      !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>("a[href]");
    if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
    const localRef = link.closest<HTMLElement>("[data-channel-task-ref]")?.dataset.channelTaskRef;
    const raw = link.getAttribute("href");
    const href = localRef && raw?.startsWith("#document-")
      ? `/${companyPrefix}/issues/${encodeURIComponent(localRef)}${raw}` : link.href;
    const pane = channelPaneFromLink(href, companyPrefix);
    if (!pane) return;
    event.preventDefault();
    open(pane);
  }

  const stripPanes: StripPane[] = [{ id: "conversation", label, kind: "conversation", pinned: true, content: conversation }];
  for (const [key, pane] of panes) {
    stripPanes.push({
      id: key, label: pane.kind === "thread" ? "Channel thread" : `${pane.kind[0]!.toUpperCase()}${pane.kind.slice(1)}`,
      kind: pane.kind === "thread" ? "task" : pane.kind,
      content: paneContent(pane, key === active, () => close(key)),
    });
  }

  return <OpenChannelPaneContext.Provider value={open}><div className="channel-workspace" data-channel-workspace="" onClickCapture={intercept}>
    {sidebar}
    <div className="channel-workspace-center">
      <div className="channel-workspace-bar">
        <button type="button" className="channel-conversation-jump" aria-current={active === "conversation"}
          onClick={() => active === "conversation" ? setFocusRequest((value) => value + 1) : update(panes, "conversation")}>
          <MessageSquare size={14} aria-hidden /> Conversation
        </button>
        <button ref={toggle} type="button" aria-label="Work pane" aria-expanded={showWork}
          aria-controls="channel-work-panel" aria-keyshortcuts="Meta+. Control+."
          title={`Work pane (${modKeyLabel()}.)`} onClick={() => switchWork(compact)}>
          <PanelRight size={17} aria-hidden />
        </button>
      </div>
      <PaneStrip label="Channel panes" panes={stripPanes} activeId={active} mobile={isMobile}
        focusRequest={focusRequest}
        onSelect={(id, options) => update(panes, id, options?.fromFocus)}
        onClose={close} onBack={active === "conversation" ? undefined : () => update(panes, "conversation")} />
    </div>
    <aside ref={workRef} id="channel-work-panel" aria-label="Channel work" tabIndex={-1}
      className="channel-work-panel" hidden={!showWork}>
      {showWork && work(panes.get(active), open)}
    </aside>
  </div></OpenChannelPaneContext.Provider>;
}
