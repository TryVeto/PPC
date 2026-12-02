import { useSessionTabs } from "./session-tabs/SessionTabsContext";
import { useState, type ReactNode } from "react";
import { StarToggle } from "./StarToggle";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Bookmark, Compass, Hash, Inbox, Plus, SquarePlus, UsersRound } from "lucide-react";
import type { Agent, AgentRoom, Channel, ChannelThreadsInboxCursor } from "@paperclipai/shared";
import { ChannelLoadError, ChannelSkeleton } from "./channel-workspace/ChannelStates";
import { Kbd } from "@/components/Kbd";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentFolderList } from "@/components/agents/AgentFolderList";
import { Button } from "@/components/ui/button";
import { Link, useNavigate } from "@/lib/router";
import { channelsApi } from "../api/channels";
import { agentChatUnavailableReason } from "../lib/agent-chat-availability";
import { agentRouteRef, cn } from "../lib/utils";

export type ChannelSection = "unread" | "saved" | "browse" | "new" | "c" | "t" | "threads" | "chats";

export function relativeTime(iso: string | null) {
  if (!iso) return "";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diff / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export const rowButton =
  "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground";

function ThreadsInbox({ companyId, selectedId, onNavigate }: { companyId: string; selectedId: string | null; onNavigate?: () => void }) {
  const inbox = useInfiniteQuery({
    queryKey: ["channels", "threads", companyId, "inbox"],
    queryFn: ({ pageParam, signal }) => channelsApi.threadsInbox(companyId, pageParam, { signal }),
    initialPageParam: undefined as ChannelThreadsInboxCursor | undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const threads = [...new Map(inbox.data?.pages.flatMap(page => page.threads).map(thread => [thread.id, thread])).values()];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
      {threads.map(thread => (
        <Link
          key={thread.id}
          to={`/channels/threads/${thread.id}`}
          onClick={onNavigate}
          aria-current={thread.id === selectedId ? "page" : undefined}
          className="flex flex-col gap-1 rounded-lg px-2.5 py-2 text-sm hover:bg-accent aria-[current=page]:bg-accent"
        >
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">#{thread.channelName}</span>
            {thread.unreadCount > 0 && <span aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />}
            <time dateTime={thread.lastActivityAt} className="shrink-0 text-xs text-muted-foreground">{relativeTime(thread.lastActivityAt)}</time>
          </span>
          <span className="line-clamp-2 break-words text-muted-foreground">{thread.preview || thread.title}</span>
          <span className="text-xs text-muted-foreground">{thread.replyCount} {thread.replyCount === 1 ? "reply" : "replies"}</span>
        </Link>
      ))}
      {inbox.isPending && <p className="p-2.5 text-sm text-muted-foreground">Loading threads…</p>}
      {inbox.isError && <p role="alert" className="p-2.5 text-sm text-destructive">{inbox.error.message}</p>}
      {inbox.isSuccess && threads.length === 0 && <p className="p-2.5 text-sm text-muted-foreground">Threads you start, reply to, save, or mute appear here.</p>}
      {inbox.hasNextPage && (
        <Button variant="ghost" size="sm" onClick={() => void inbox.fetchNextPage()} disabled={inbox.isFetching}>
          {inbox.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}

function SidebarPlace({ tabs, to, active, className, navigate, onNavigate, children }: {
  tabs: boolean; to: string; active: boolean; className: string;
  navigate: ReturnType<typeof useNavigate>; onNavigate?: () => void; children: ReactNode;
}) {
  return tabs ? <Link to={to} aria-current={active} className={className}
    onClick={(event) => { if (!event.defaultPrevented) onNavigate?.(); }}>{children}</Link>
    : <button type="button" aria-current={active} onClick={() => { navigate(to); onNavigate?.(); }} className={className}>{children}</button>;
}

function ChannelRows({ channels, currentChannelId, onNavigate, starsKey }: {
  channels: Channel[];
  currentChannelId: string | null;
  onNavigate?: () => void;
  starsKey: string | null;
}) {
  const [starredIds, setStarredIds] = useState(() => {
    try {
      const saved: unknown = starsKey ? JSON.parse(localStorage.getItem(starsKey) ?? "[]") : [];
      if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === "string"));
    } catch { /* No stored stars are available. */ }
    return new Set<string>();
  });
  const starred: Channel[] = [];
  const rest: Channel[] = [];
  for (const channel of channels) {
    (starredIds.has(channel.id) ? starred : rest).push(channel);
  }
  const navigate = useNavigate();
  const tabs = useSessionTabs();

  function setStarred(id: string, value: boolean) {
    const next = new Set(starredIds);
    if (value) next.add(id);
    else next.delete(id);
    try {
      if (starsKey) localStorage.setItem(starsKey, JSON.stringify([...next]));
    } catch { /* Keep the current browser view usable without storage. */ }
    setStarredIds(next);
  }

  const renderChannel = (channel: Channel) => {
    const unread = channel.unreadThreadCount > 0;
    return (
      <div key={channel.id} className="group flex min-w-0 items-center">
        <SidebarPlace tabs={!!tabs} to={`/channels/c/${channel.id}`} active={channel.id === currentChannelId}
          navigate={navigate} onNavigate={onNavigate} className={cn(rowButton, "min-w-0")}>
          <Hash className="size-4 shrink-0" />
          <span className={cn("truncate", unread && "font-semibold text-foreground")}>{channel.name}</span>
        </SidebarPlace>
        {starsKey && <StarToggle resourceName={channel.name} starred={starredIds.has(channel.id)}
          onToggle={(value) => setStarred(channel.id, value)} />}
      </div>
    );
  };

  return (
    <div className="flex flex-col">
      {starred.length > 0 && <h2 className="px-2.5 py-2 text-(length:--channels-first-type-micro) font-medium text-muted-foreground">Starred</h2>}
      {starred.map(renderChannel)}
      {rest.length > 0 && <h2 className="px-2.5 py-2 text-(length:--channels-first-type-micro) font-medium text-muted-foreground">Channels</h2>}
      {rest.map(renderChannel)}
    </div>
  );
}

export function ChannelsSidebar({
  companyId,
  channels,
  agents,
  section,
  selectedId,
  currentChannelId,
  unreadCount,
  onNewThread,
  onNewChannel,
  channelsFirst = false,
  onNavigate,
  viewerId,
  channelLoading, channelError, retryChannels, rooms, roomsLoading, roomsError, retryRooms, roomId, directRef, conference, conferenceSelected,
}: {
  companyId: string;
  channels: Channel[];
  agents: Agent[];
  section: ChannelSection;
  selectedId: string | null;
  currentChannelId: string | null;
  unreadCount: number;
  onNewThread: () => void;
  onNewChannel: () => void;
  channelsFirst?: boolean;
  viewerId?: string | null;
  onNavigate?: () => void;
  channelLoading?: boolean;
  channelError?: unknown;
  retryChannels?: () => void;
  rooms?: AgentRoom[];
  roomsLoading?: boolean;
  roomsError?: unknown;
  retryRooms?: () => void;
  roomId?: string;
  directRef?: string;
  conference?: boolean;
  conferenceSelected?: boolean;
}) {
  const navigate = useNavigate();
  const tabs = useSessionTabs();
  const joined = channels.filter((c) => c.joined);
  const starsKey = channelsFirst && viewerId ? `paperclip:channel-stars:${companyId}:${viewerId}` : null;
  return (
    <aside aria-label={channelsFirst ? "Channel list" : undefined} className={cn(
      channelsFirst ? "channels-first-inner-sidebar flex min-h-0 flex-col px-3 py-2" : cn(
      "shrink-0 flex-col border-r border-border bg-muted/30 px-3 pb-3 pt-3 md:flex md:w-72",
      (section === "threads" && !selectedId) || section === "chats" ? "flex w-full" : "hidden",
      ),
    )}>
      {channelsFirst && <h1 className="channel-sidebar-title">Channels</h1>}
      <nav aria-label="Channel views" className="mb-2 flex shrink-0 gap-1">
        <Link to={channelsFirst ? "/channels" : "/channels/chats"} onClick={onNavigate} aria-current={!roomId && !directRef && !conferenceSelected && section !== "threads"} className={rowButton}>Chats</Link>
        <Link to="/channels/threads" onClick={onNavigate} aria-current={section === "threads"} className={rowButton}>Threads</Link>
      </nav>
      {section === "threads" ? <ThreadsInbox companyId={companyId} selectedId={selectedId} onNavigate={onNavigate} /> : (
        <div className="flex min-h-0 flex-col overflow-y-auto">
          {!channelsFirst && <button
            type="button"
            onClick={() => { onNewThread(); onNavigate?.(); }}
            className="button-press flex h-10 items-center gap-2.5 rounded-lg px-2.5 text-[15px] font-medium hover:bg-accent"
          >
            <span className="flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground"><Plus className="size-[13px]" /></span>
            New thread
            <Kbd reveal keys="N" />
          </button>}
          <SidebarPlace tabs={!!tabs} to="/channels/unread" active={section === "unread" || section === "chats"} navigate={navigate} onNavigate={onNavigate} className={cn(rowButton, "mt-2")}>
            <Inbox className="size-[17px]" />Unread
            {unreadCount > 0 ? <span className="ml-auto text-xs tabular-nums text-muted-foreground">{unreadCount}</span> : null}
          </SidebarPlace>
          <SidebarPlace tabs={!!tabs} to="/channels/saved" active={section === "saved"} navigate={navigate} onNavigate={onNavigate} className={rowButton}>
            <Bookmark className="size-[17px]" />Saved
          </SidebarPlace>
          {!channelsFirst && <span className="mt-6 px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Channels</span>}
          <button type="button" onClick={onNewChannel} className={rowButton}>
            <SquarePlus className="size-[17px]" />New channel
          </button>
          <SidebarPlace tabs={!!tabs} to="/channels/browse" active={section === "browse"} navigate={navigate} onNavigate={onNavigate} className={rowButton}>
            <Compass className="size-[17px]" />Browse channels
          </SidebarPlace>
          {channelsFirst && channelLoading && <ChannelSkeleton label="Loading channels" />}
          {channelsFirst && channelError != null && retryChannels && <ChannelLoadError label="channels" error={channelError} retry={retryChannels} />}
          {channelsFirst && roomsLoading && <ChannelSkeleton label="Loading rooms" />}
          {channelsFirst && roomsError != null && retryRooms && <ChannelLoadError label="rooms" error={roomsError} retry={retryRooms} />}
          {channelsFirst ? (
            <ChannelRows key={starsKey ?? companyId} starsKey={starsKey} channels={joined}
              currentChannelId={currentChannelId} onNavigate={onNavigate} />
          ) : <div className="flex flex-col">
            {joined.map((channel) => {
              const unread = channel.unreadThreadCount > 0;
              return (
                <button
                  key={channel.id}
                  type="button"
                  aria-current={channel.id === currentChannelId}
                  onClick={() => { navigate(`/channels/c/${channel.id}`); onNavigate?.(); }}
                  className={rowButton}
                >
                  <Hash className="size-[17px] shrink-0" />
                  <span className={cn("truncate", unread && "font-semibold text-foreground")}>{channel.name}</span>
                  {unread ? <span className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" /> : null}
                </button>
              );
            })}
          </div>}
          {channelsFirst && (rooms?.length || conference) ? <>
            <h2 className="mt-4 px-2.5 pb-1.5 text-(length:--channels-first-type-micro) font-medium text-muted-foreground">Rooms</h2>
            {conference && <Link to="/board-chat" className={rowButton} aria-current={conferenceSelected} onClick={onNavigate}>
              <UsersRound className="size-4 shrink-0" />Conference room
            </Link>}
            {rooms?.map((room) => <Link key={room.id} to={`/rooms/${room.id}`} aria-current={room.id === roomId}
              className={rowButton} onClick={onNavigate}>
              <UsersRound className="size-4 shrink-0" /><span className="truncate">{room.name}</span>
            </Link>)}
          </> : null}
          {(channelsFirst || agents.length > 0) && (
            <>
              <h2 className="mt-4 px-2.5 pb-1.5 text-xs font-medium text-muted-foreground">Agents</h2>
              <AgentFolderList key={companyId} companyId={companyId} agents={agents} renderRow={agent => {
                const reason = agentChatUnavailableReason(agent);
                return (
                  <Link key={agent.id} to={`/chats/${agentRouteRef(agent)}`} onClick={onNavigate} className={cn(rowButton, "shrink-0")}
                    aria-current={channelsFirst ? directRef === agentRouteRef(agent) || directRef === agent.id : undefined}>
                    <AgentAvatar agent={agent} size={20} />
                    <span className="truncate">{agent.name}</span>
                    {!channelsFirst && <span
                      role="img"
                      aria-label={reason ? "Unavailable" : "Available"}
                      title={reason ?? "Available"}
                      className={cn("ml-auto size-1.5 shrink-0 rounded-full", reason ? "bg-muted-foreground" : "bg-(--status-task-done)")}
                    />}
                  </Link>
                );
              }} />
            </>
          )}
        </div>
      )}
    </aside>
  );
}
