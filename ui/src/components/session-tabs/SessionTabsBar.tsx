import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent, AgentRoom, Channel, ChannelThreadDetail, Issue } from "@paperclipai/shared";
import {
  ArrowLeft, ArrowRight, Bot, CircleCheck, Ellipsis, Files, Hash, Inbox,
  MapPin, MessageCircle, MessagesSquare, Plus, Repeat, RotateCcw, Settings, X,
} from "lucide-react";
import { useWorkStatus } from "@/context/WorkStatusContext";
import { sessionsQueryKey } from "@/hooks/useSessions";
import { useAttentionBadge } from "@/hooks/useAttentionViews";
import { queryKeys } from "@/lib/queryKeys";
import { agentRouteRef } from "@/lib/utils";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { OPEN_PLACE_PICKER, useSessionTabs } from "./SessionTabsContext";
import { activeTab, currentEntry, type PlaceTab } from "./session-tabs-state";
import "./session-tabs.css";

const places = {
  channels: [Hash, "Channels"],
  inbox: [Inbox, "Inbox"],
  issues: [CircleCheck, "Tasks"],
  sessions: [MessagesSquare, "Sessions"],
  agents: [Bot, "Agents"],
  chats: [MessageCircle, "Agent chats"],
  routines: [Repeat, "Loops"],
  artifacts: [Files, "Files"],
  rooms: [MessagesSquare, "Rooms"],
  "board-chat": [MessagesSquare, "Conference room"],
  company: [Settings, "Settings"],
} as const;

function placeParts(url: string) {
  return url.split(/[?#]/, 1)[0]!.split("/").slice(2);
}

function readable(segment: string) {
  try { segment = decodeURIComponent(segment); } catch { /* Keep the URL segment. */ }
  const text = segment.replace(/-/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function placeLabel(url: string) {
  const [surface = "", ref, detail] = placeParts(url);
  if (surface === "channels" && ref) {
    if (ref === "c" && detail) return "#" + detail;
    if (ref === "t" || ref === "threads" && detail) return "Channel thread";
    if (ref === "browse") return "Browse channels";
    if (ref === "new") return "New thread";
    if (["saved", "unread", "threads"].includes(ref)) return readable(ref);
  }
  if (ref && ["issues", "sessions", "chats", "rooms"].includes(surface)) return ref;
  return places[surface as keyof typeof places]?.[1] ?? (surface ? readable(surface) : "Place");
}

function usePlaceDirectory(companyId: string, userId: string | null) {
  // Observe the existing company lists. The tab bar does not refetch lists
  // that the rail or destination already owns.
  const { data: channels } = useQuery<Channel[]>({ queryKey: ["channels", "list", companyId], enabled: false });
  const { data: agents } = useQuery<Agent[]>({ queryKey: queryKeys.agents.list(companyId), enabled: false });
  const { data: rooms } = useQuery<AgentRoom[]>({ queryKey: ["agent-rooms", companyId], enabled: false });
  const { data: sessions } = useQuery<Issue[]>({ queryKey: sessionsQueryKey(companyId, false, userId), enabled: false });
  return useMemo(() => ({
    channels: new Map(channels?.filter((value) => value.companyId === companyId).map((value) => [value.id, value])),
    agents: new Map(agents?.filter((value) => value.companyId === companyId)
      .flatMap((value) => [[value.id, value], [agentRouteRef(value), value]] as const)),
    rooms: new Map(rooms?.filter((value) => value.companyId === companyId).map((value) => [value.id, value])),
    sessions: new Map(sessions?.filter((row) => row.companyId === companyId)
      .flatMap((row) => [[row.id, row], [row.identifier ?? row.id, row]] as const)),
  }), [agents, channels, companyId, rooms, sessions]);
}

function TabContents({ tab, companyId, directory, inboxCount, rename }: {
  tab: PlaceTab; companyId: string; directory: ReturnType<typeof usePlaceDirectory>; inboxCount: number;
  rename: (id: number, url: string, name: string) => void;
}) {
  const workStatus = useWorkStatus();
  const url = currentEntry(tab).url;
  const [surface = "", ref = "", detail = ""] = placeParts(url);
  const issueRef = surface === "issues" || surface === "sessions" ? ref : "";
  const channelId = surface === "channels" && ref === "c" ? detail : "";
  const threadId = surface === "channels" && (ref === "t" || ref === "threads") ? detail : "";
  const issue = useQuery<Issue>({ queryKey: [...queryKeys.issues.detail(issueRef), "core"], enabled: false }).data;
  const channel = useQuery<Channel>({ queryKey: ["channels", "detail", companyId, channelId || null], enabled: false }).data;
  const thread = useQuery<ChannelThreadDetail>({ queryKey: ["channels", "thread", threadId], enabled: false }).data;
  const agent = surface === "agents" || surface === "chats" ? directory.agents.get(ref) : undefined;
  const room = surface === "rooms" ? directory.rooms.get(ref) : undefined;
  const channelName = directory.channels.get(channelId)?.name ?? (channel?.companyId === companyId ? channel?.name : undefined);
  const task = issue?.companyId === companyId ? issue : directory.sessions.get(issueRef);
  const name = task?.title ?? agent?.name ?? room?.name
    ?? (channelName ? "#" + channelName : undefined) ?? (thread?.companyId === companyId ? thread?.title : undefined);
  const label = name ?? tab.label ?? placeLabel(url);
  const Icon = places[surface as keyof typeof places]?.[0] ?? MapPin;
  const status = task ? workStatus.forIssue(task) : agent ? workStatus.forAgent(agent) : null;
  const tone = (surface === "inbox" && inboxCount > 0) || status?.needsAttention ? "needs-you"
    : status?.working || thread?.companyId === companyId && thread.activeAgentId ? "running" : null;
  useEffect(() => { if (name) rename(tab.id, url, name); }, [name, rename, tab.id, url]);

  return <>
    <Icon aria-hidden="true" />
    <span className="session-tab-label" title={label}>{label}</span>
    {tone && <span className="session-tab-dot" data-tone={tone} role="img" aria-label={tone === "running" ? "Running" : "Needs you"} />}
  </>;
}

export function SessionTabsBar() {
  const tabs = useSessionTabs()!;
  const { state, companyId } = tabs;
  const active = activeTab(state);
  const scroller = useRef<HTMLDivElement>(null);
  const dragSource = useRef<number | null>(null);
  const directory = usePlaceDirectory(companyId, tabs.userId);
  const { count } = useAttentionBadge(companyId);
  const openPicker = () => window.dispatchEvent(new Event(OPEN_PLACE_PICKER));

  useLayoutEffect(() => {
    const viewport = scroller.current;
    const tab = viewport?.querySelector<HTMLElement>(`[data-tab-frame="${state.active}"]`);
    if (!viewport || !tab) return;
    const reveal = () => {
      const bounds = viewport.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      if (item.left < bounds.left) viewport.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) viewport.scrollLeft += item.right - bounds.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [state.active, state.tabs]);

  function onKeyDown(event: KeyboardEvent, index: number) {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const length = state.tabs.length;
    const next = event.key === "ArrowLeft" ? (index - 1 + length) % length
      : event.key === "ArrowRight" ? (index + 1) % length
        : event.key === "Home" ? 0 : event.key === "End" ? length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    tabs.select(state.tabs[next]!.id, true);
  }

  const activeIndex = state.tabs.indexOf(active);
  return <div className="session-tabs-bar" data-session-tabs="">
    <div className="session-tabs-scroll" ref={scroller} role="tablist" aria-label="Open places">
      {state.tabs.map((tab, index) => {
        const selected = state.active === tab.id;
        return <div key={tab.id} className="session-tab-frame" data-tab-frame={tab.id} data-selected={selected}
          draggable onDragStart={(event) => {
            dragSource.current = tab.id;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData("text/plain", String(tab.id));
          }}
          onDragEnd={() => { dragSource.current = null; }}
          onDragOver={(event) => { if (dragSource.current !== null) event.preventDefault(); }}
          onDrop={(event) => {
            if (dragSource.current === null) return;
            event.preventDefault();
            tabs.reorder(dragSource.current, tab.id);
            dragSource.current = null;
          }}>
          <button type="button" role="tab" data-place-tab={tab.id} aria-selected={selected} aria-controls="main-content"
            tabIndex={selected ? 0 : -1} className="session-tab"
            onClick={() => tabs.select(tab.id, true)} onKeyDown={(event) => onKeyDown(event, index)}>
            <TabContents tab={tab} companyId={companyId} directory={directory} inboxCount={count} rename={tabs.rename} />
          </button>
          <button type="button" className="session-tab-control session-tab-close"
            tabIndex={selected ? 0 : -1} aria-label={`Close ${tab.label ?? placeLabel(currentEntry(tab).url)} tab`}
            onClick={() => tabs.close(tab.id, true)}><X aria-hidden="true" /></button>
        </div>;
      })}
    </div>
    <button type="button" className="session-tab-control" title="New tab" aria-label="New tab" aria-keyshortcuts="Meta+T"
      onClick={openPicker}><Plus aria-hidden="true" /></button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="session-tab-control" title="Tab actions" aria-label="Tab actions"><Ellipsis aria-hidden="true" /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem disabled={active.index === 0} onSelect={() => tabs.go(-1)}><ArrowLeft />Back</DropdownMenuItem>
        <DropdownMenuItem disabled={active.index >= active.entries.length - 1} onSelect={() => tabs.go(1)}><ArrowRight />Forward</DropdownMenuItem>
        <DropdownMenuItem disabled={state.closed.length === 0} onSelect={tabs.reopen}><RotateCcw />Reopen closed tab</DropdownMenuItem>
        <DropdownMenuItem disabled={activeIndex === 0} onSelect={() => tabs.reorder(active.id, state.tabs[activeIndex - 1]!.id)}>
          <ArrowLeft />Move tab left
        </DropdownMenuItem>
        <DropdownMenuItem disabled={activeIndex === state.tabs.length - 1} onSelect={() => tabs.reorder(active.id, state.tabs[activeIndex + 1]!.id)}>
          <ArrowRight />Move tab right
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
