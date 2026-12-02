import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { useEffect, useState } from "react";
import { MessageCircle } from "lucide-react";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentChatStatusDot } from "@/components/chat/AgentChatStatusDot";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useAgentChatNavigation, useOpenAgentChat } from "@/hooks/useAgentChatNavigation";
import { useWorkingAgentIds } from "@/hooks/useCompanyLiveRuns";
import { recordedAgentChatIssueId, useRecentAgentChats } from "@/lib/recent-agent-chats";
import { Link, useLocation, useNavigate } from "@/lib/router";
import { companyDefaultAgent, isPrimaryAgent } from "@/lib/agent-chat-targets";
import { agentRouteRef } from "@/lib/utils";

export function AgentChats({ embedded = false }: { embedded?: boolean } = {}) {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { companyId, userId, enabled, loaded, agents, chats, session } = useAgentChatNavigation();
  useEffect(() => { if (!embedded) setBreadcrumbs([{ label: "Agents" }]); }, [setBreadcrumbs, embedded]);
  return <AgentChatsContent key={`${companyId}:${userId}`} companyId={companyId} userId={userId}
    enabled={enabled} loaded={loaded} agents={agents} chats={chats} session={session} embedded={embedded} />;
}

function AgentChatsContent({ companyId, userId, enabled, loaded, agents, chats, session, embedded }: Pick<ReturnType<typeof useAgentChatNavigation>, "companyId" | "userId" | "enabled" | "loaded" | "agents" | "chats" | "session"> & { embedded: boolean }) {
  const workingAgentIds = useWorkingAgentIds(companyId);
  const primary = usePrimaryAgentPresentation(companyId);
  const openChat = useOpenAgentChat(companyId, userId);
  const navigate = useNavigate();
  const location = useLocation();
  const recentIds = useRecentAgentChats(companyId ?? "", userId);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const agentsView = useQueryView(agents);
  const sessionView = useQueryView(session);
  const chatsView = useQueryView(chats);
  // Only a real failure blocks the entry redirect; an outage waits it out below.
  const blockingError = agentsView.kind === "error" ? agents.error : sessionView.kind === "error" ? session.error : null;
  const reconnecting = agentsView.kind === "reconnecting" || sessionView.kind === "reconnecting" || chatsView.kind === "reconnecting";
  const primaryAgents = (agents.data ?? []).filter(isPrimaryAgent);
  const defaultAgent = companyDefaultAgent(primaryAgents);
  const firstId = recentIds[0];
  const firstAgent = primaryAgents.find(agent => agent.id === firstId);
  // When a company default is set, resume recent conversations only if they
  // have history. An empty visit is still a new chat.
  const needsHistory = !!firstId && (Boolean(defaultAgent) || !firstAgent || !!recordedAgentChatIssueId(companyId ?? "", userId, firstId));
  const resolvingRecent = recentIds.length > 0 && !blockingError && (!agents.isFetched || !session.isFetched || (needsHistory && !chats.isFetched && !chats.error));
  const recentChatPath = loaded && enabled && companyId && !blockingError && !resolvingRecent
    ? recentIds.map(id => {
      const agent = agents.data?.find(item => item.id === id);
      const historyIssue = chats.data?.find(chat => chat.conversationAgentId === id);
      const savedIssueId = recordedAgentChatIssueId(companyId, userId, id);
      // A deleted or inaccessible issue must not silently reopen as a new chat.
      if (savedIssueId && chats.isSuccess && historyIssue?.id !== savedIssueId) return null;
      if (defaultAgent && !historyIssue) return null;
      if (agent && (isPrimaryAgent(agent) || historyIssue)) return `/chats/${encodeURIComponent(agentRouteRef(agent))}`;
      if (historyIssue) return `/chats/${encodeURIComponent(id)}`;
      return null;
    }).find((path): path is string => path !== null)
    : undefined;
  const primaryAgent = defaultAgent ?? primaryAgents.find(agent => agent.id === primary?.primaryAgentId
    && agent.status !== "terminated" && agent.status !== "pending_approval");
  const entryPath = recentChatPath ?? (loaded && enabled && !blockingError && !resolvingRecent
    && agents.isFetched && session.isFetched && (defaultAgent || !primary?.loading) && primaryAgent
    ? `/chats/${encodeURIComponent(agentRouteRef(primaryAgent))}` : undefined);
  useEffect(() => {
    if (entryPath) navigate(embedded ? entryPath + location.search + location.hash : entryPath, { replace: true, state: location.state });
  }, [navigate, entryPath, embedded, location.search, location.hash, location.state]);
  if (!loaded) return <p role="status" className="text-sm text-muted-foreground">Loading chat…</p>;
  if (!enabled) return <p className="text-sm text-muted-foreground">Agent Chat is off for this instance. An administrator can enable it in <Link className="underline underline-offset-4" to="/company/settings/instance/experimental#experimental-enableAgentChat">Experimental settings</Link>. Your workspace preference does not change Chat availability.</p>;
  if (!companyId) return <p className="text-sm text-muted-foreground">Select a company to start a conversation.</p>;
  if (reconnecting) return <p role="status" className="text-sm text-muted-foreground">Loading chat…</p>;
  if (resolvingRecent || entryPath || primary?.loading) return <p role="status" className="text-sm text-muted-foreground">Opening chat…</p>;
  const error = blockingError ?? (recentIds.length > 0 && chatsView.kind === "error" ? chats.error : null);
  return <div className="mx-auto flex h-full max-w-xl flex-col justify-center gap-6 px-4 py-12">
    <div className="flex flex-col gap-3">
      <MessageCircle className="size-6 text-muted-foreground" />
      <h1 className="text-xl font-semibold">Who would you like to talk to?</h1>
      <p className="text-sm leading-relaxed text-muted-foreground">Ask a question, think through an idea, or plan the next step with your team.</p>
    </div>
    {error ? <QueryErrorState error={error} action="load your chats" onRetry={() => { agentsView.retry(); chatsView.retry(); sessionView.retry(); }} />
      : agents.isPending || session.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading agents…</p>
      : <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {primaryAgents.slice(0, 6).map(agent => <button key={agent.id} type="button" disabled={openingId !== null}
          onClick={async () => {
            setOpeningId(agent.id); setOpenError(null);
            try { await openChat(agent); } catch (error) { setOpenError(error instanceof Error ? error.message : "Couldn’t open chat. Try again."); } finally { setOpeningId(null); }
          }} className="flex items-center gap-3 rounded-lg border border-border p-4 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
          <AgentAvatar agent={agent} size={32} />
          <span className="flex min-w-0 flex-col gap-1"><span className="truncate text-sm font-medium">{agent.name}</span><span className="text-xs text-muted-foreground">{openingId === agent.id ? "Opening chat…" : agent.title ?? agent.role}</span></span>
          <span className="ml-auto"><AgentChatStatusDot status={agent.status} working={workingAgentIds.has(agent.id)} /></span>
        </button>)}
      </div>}
    {openError && <p role="alert" className="text-sm text-destructive">{openError}</p>}
    {agents.isSuccess && primaryAgents.length === 0 && <p className="text-sm text-muted-foreground">Add an agent to start a conversation.</p>}
    <Button variant="ghost" className="self-start" asChild><Link to="/agents/all">Browse all agents</Link></Button>
  </div>;
}
