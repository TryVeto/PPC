import { useState, type ReactNode } from "react";
import type { Agent, AgentRoom, Channel } from "@paperclipai/shared";
import { AgentChat } from "@/pages/AgentChat";
import { AgentChats } from "@/pages/AgentChats";
import { RoomView } from "@/pages/AgentRooms";
import { BoardChat } from "@/pages/BoardChat";
import { SessionTaskDetail } from "@/components/sessions/SessionPanes";
import { Link } from "@/lib/router";
import { ChannelFilePane } from "./ChannelFilePane";
import { ChannelSettings } from "./ChannelSettings";
import { ChannelWorkspace } from "./ChannelWorkspace";
import { ChannelWorkPanel } from "./ChannelWorkPanel";
import type { ChannelPane } from "./channel-pane-route";
import { useConferenceRoomChatEnabled } from "@/hooks/useConferenceRoomChatEnabled";
import { ChannelSkeleton } from "./ChannelStates";

export type ChannelProjection = "rooms" | "direct" | "conference";

export function ChannelHome({ sidebar, content, companyId, companyPrefix, viewerId, agents, label, projection, projectionId,
  rootIds, channel, room, renderThread, settings, setSettings }: {
  sidebar: ReactNode; content: ReactNode; companyId: string; companyPrefix: string; viewerId: string | null;
  agents: Map<string, Agent>; label: string; projection?: ChannelProjection; projectionId?: string;
  rootIds: readonly string[]; channel?: Channel; room?: AgentRoom;
  renderThread: (pane: ChannelPane, close: () => void) => ReactNode;
  settings: boolean; setSettings: (value: boolean) => void;
}) {
  const [conversationIssue, setConversationIssue] = useState<string | null>(null);
  const [agentName, setAgentName] = useState<string>();
  const conference = useConferenceRoomChatEnabled();
  const associated = conversationIssue ? [conversationIssue] : rootIds;

  let conversation = content;
  if (projection === "direct") {
    conversation = projectionId ? <AgentChat embeddedRef={projectionId} onIssue={setConversationIssue} onAgent={setAgentName} />
      : <div className="p-4"><AgentChats embedded /></div>;
  } else if (projection === "rooms" && projectionId) {
    conversation = <RoomView roomId={projectionId} agentsById={agents} embedded onSettings={room ? () => setSettings(true) : undefined} />;
  } else if (projection === "conference") {
    if (!conference.loaded) conversation = <ChannelSkeleton />;
    else if (conference.enabled) conversation = <BoardChat embedded onIssue={setConversationIssue} onSettings={() => setSettings(true)} />;
    else conversation = <p className="channel-notice">Conference room is disabled in Experimental settings.</p>;
  }

  function renderPane(pane: ChannelPane, active: boolean, close: () => void) {
    if (pane.kind === "thread") return renderThread(pane, close);
    if (pane.kind === "file") {
      return <ChannelFilePane key={`${pane.ref}:${pane.detail ?? ""}`} companyId={companyId}
        pane={pane} active={active} close={close} />;
    }
    const params = new URLSearchParams(pane.detail?.split("#", 1)[0] ?? "");
    const run = pane.kind === "session" ? params.get("run") : null;
    const agentId = run ? params.get("agent") : null;
    return <>
      {run && agentId && <Link className="channel-run-link" to={`/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(run)}`}>Open run details</Link>}
      <SessionTaskDetail issueRef={pane.ref} paneActive={active} embedded paneKind={pane.kind}
        paneLink={pane.detail?.startsWith("?") || pane.detail?.startsWith("#") ? pane.detail : undefined} />
    </>;
  }

  return <>
    <ChannelWorkspace sidebar={sidebar} conversation={conversation} label={agentName ?? label} companyPrefix={companyPrefix}
      paneContent={renderPane} work={(activePane, open) => <ChannelWorkPanel companyId={companyId} rootIds={associated}
        agents={agents} viewerId={viewerId} activePane={activePane} open={open} />} />
    {(channel || room || projection === "conference") && <ChannelSettings channel={channel} room={room} companyId={companyId}
      taskIds={associated} open={settings} onOpenChange={setSettings} />}
  </>;
}
