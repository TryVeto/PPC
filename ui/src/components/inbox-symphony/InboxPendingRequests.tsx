import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { Agent, Approval } from "@paperclipai/shared";
import { useAccountSessionQuery } from "@/api/companies-query";
import { ApprovalQueueRow } from "@/components/ApprovalQueueRow";
import { approvalSubject, typeLabel } from "@/components/ApprovalPayload";
import { QueryErrorState } from "@/components/QueryView";
import type { useApprovalQueue } from "@/hooks/useApprovalQueue";
import { coordinatorCardTitle } from "@/lib/coordinator-attention";
import { inboxApprovalThreadKey, type InboxRequest } from "@/lib/inbox-request-groups";
import { Link } from "@/lib/router";

const requestRow = "flex min-h-10 w-full min-w-0 items-center gap-3 rounded-(--channels-first-radius-control) px-3 py-2 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring";

function requestTitle(request: InboxRequest): string {
  if (request.kind === "decision") return request.thread.title;
  const { entry } = request;
  if (entry.kind === "board") return approvalSubject(entry.item.payload) ?? typeLabel[entry.item.type];
  if (entry.kind === "tool") return entry.item.toolTitle ?? entry.item.toolName;
  return coordinatorCardTitle(entry.item);
}

function RequestGroup({ requests, companyId, agentMap, userId, personalThreads, boardById }: {
  requests: InboxRequest[];
  companyId: string;
  agentMap: Map<string, Agent>;
  userId: string | null;
  personalThreads: ReadonlyMap<string, string>;
  boardById: ReadonlyMap<string, Approval>;
}) {
  const [expanded, setExpanded] = useState(false);
  const first = requests[0]!;
  const label = first.kind === "decision" ? "Decision" : "Approval";
  const title = requestTitle(first);
  const grouped = requests.length > 1;
  const approval = first.kind === "approval" && (first.entry.kind === "board" ? first.entry.item
    : first.entry.kind === "attention" && first.entry.item.sourceKind === "approval"
      ? boardById.get(first.entry.item.subject.id) : null);
  const action = approval && approval.payload.recommendedAction;
  const memberRows = (expanded || (first.kind === "decision" && !grouped)) && requests.map((request) => {
    if (request.kind === "decision") {
      return (
        <Link key={request.key} className={requestRow} to={`/inbox/mine/${encodeURIComponent(request.thread.id)}`}>
          <span className="min-w-0 flex-1 break-words font-medium">{requestTitle(request)}</span>
          <span className="shrink-0 text-muted-foreground">{grouped ? request.thread.who : label}</span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </Link>
      );
    }
    const threadKey = inboxApprovalThreadKey(request.entry);
    const threadId = threadKey ? personalThreads.get(threadKey) : undefined;
    return (
      <div key={request.key} className="grid min-w-0 gap-1">
        <ApprovalQueueRow entry={request.entry} companyId={companyId} agentMap={agentMap} userId={userId} />
        {threadId ? (
          <Link to={`/inbox/mine/${encodeURIComponent(threadId)}`}
            className="flex min-h-6 w-fit items-center rounded-(--channels-first-radius-control) px-2 text-(length:--channels-first-type-meta) text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            Open Inbox thread
          </Link>
        ) : null}
      </div>
    );
  });

  if (first.kind === "decision" && !grouped) return <li>{memberRows}</li>;
  return (
    <li className="min-w-0">
      <details className="group/request" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className={`${requestRow} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open/request:rotate-90" />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
            <span className="min-w-0 break-words font-medium">{title}</span>
            {typeof action === "string" && action.trim() && action !== title ? (
              <span className="min-w-0 truncate text-muted-foreground">{action}</span>
            ) : null}
          </span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {grouped ? `${requests.length} ${label.toLowerCase()}s` : label}
          </span>
        </summary>
        <div className="grid min-w-0 gap-2 px-3 pb-3">{memberRows}</div>
      </details>
    </li>
  );
}

export function InboxPendingRequests({ companyId, agentMap, queue, groups, personalThreads }: {
  companyId: string;
  agentMap: Map<string, Agent>;
  queue: ReturnType<typeof useApprovalQueue>;
  groups: InboxRequest[][];
  personalThreads: ReadonlyMap<string, string>;
}) {
  const session = useAccountSessionQuery();
  const boardById = useMemo(() => new Map(queue.board.data?.map((approval) => [approval.id, approval])), [queue.board.data]);
  const sources = [
    { label: "approval requests", query: queue.attention },
    { label: "board approvals", query: queue.board },
    { label: "tool reviews", query: queue.tools },
  ];
  const errors = sources.filter(({ query }) => query.isError && query.data === undefined);
  const loading = !queue.accountReady || sources.some(({ query }) => query.isLoading);
  if (!loading && !groups.length && !errors.length) return null;

  return (
    <section data-inbox-requests="" aria-label="Pending requests" className="min-w-0 text-(length:--channels-first-type-body)">
      <h2 className="pb-1 text-(length:--channels-first-type-section) font-semibold">Pending requests</h2>
      {!queue.accountReady && session.isError ? (
        <QueryErrorState error={session.error} action="load approvals" onRetry={() => void session.refetch()} retrying={session.isFetching} />
      ) : loading ? (
        <p role="status" className="text-muted-foreground">Loading approvals…</p>
      ) : null}
      {errors.map(({ label, query }) => (
        <QueryErrorState key={label} error={query.error} action={`load ${label}`} onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ))}
      <ul className="divide-y divide-border border-y border-border">
        {groups.map((group) => (
          <RequestGroup key={group[0]!.key} requests={group} companyId={companyId} agentMap={agentMap} userId={queue.userId} personalThreads={personalThreads} boardById={boardById} />
        ))}
      </ul>
    </section>
  );
}
