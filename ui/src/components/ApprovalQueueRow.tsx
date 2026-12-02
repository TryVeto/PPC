import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Agent, Approval, AttentionItem } from "@paperclipai/shared";
import { approvalsApi } from "../api/approvals";
import { describeError } from "../api/errors";
import { attentionOtherAudienceUserId } from "../lib/attention-close";
import type { ApprovalQueueEntry } from "../lib/approval-queue";
import { queryKeys } from "../lib/queryKeys";
import { ReviewRow } from "../pages/apps/ReviewQueueCard";
import { ApprovalCard } from "./ApprovalCard";
import { AttentionQueueRow } from "./AttentionQueueRow";
import { TaskReviewApprovalActions } from "./TaskReviewApprovalActions";

function startsExpanded(item: AttentionItem) {
  return (item.sourceKind === "review" && item.inlineResolvable)
    || item.subject.metadata?.kind === "connection_intent"
    || item.subject.metadata?.kind === "request_item_verdicts"
    || item.subject.metadata?.requestKind === "connection"
    || item.subject.metadata?.requestKind === "tool_action";
}

export function ApprovalQueueRow({ entry, companyId, agentMap, userId }: {
  entry: ApprovalQueueEntry;
  companyId: string;
  agentMap: Map<string, Agent>;
  userId: string | null;
}) {
  if (entry.kind === "board") {
    return <BoardApprovalRow approval={entry.item} agent={agentMap.get(entry.item.requestedByAgentId ?? "")} />;
  }
  if (entry.kind === "tool") {
    const item = entry.item;
    return <ReviewRow companyId={companyId} item={item} plain={false} decision showTaskLink agent={agentMap.get(item.requestedByAgentId ?? "")} />;
  }
  return <AttentionApprovalRow item={entry.item} companyId={companyId} agentMap={agentMap} userId={userId} />;
}

function AttentionApprovalRow({ item, companyId, agentMap, userId }: {
  item: AttentionItem;
  companyId: string;
  agentMap: Map<string, Agent>;
  userId: string | null;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const reviewActions = item.sourceKind === "review" && !item.inlineResolvable
    && !attentionOtherAudienceUserId(item, userId) ? <TaskReviewApprovalActions item={item} /> : undefined;
  return (
    <AttentionQueueRow
      item={item}
      companyId={companyId}
      agentMap={agentMap}
      currentUserId={userId}
      expanded={expanded ?? startsExpanded(item)}
      onToggleExpand={() => setExpanded(!(expanded ?? startsExpanded(item)))}
      approvalQueue
      reviewActions={reviewActions}
    />
  );
}

export function BoardApprovalRow({ approval, agent }: { approval: Approval; agent?: Agent }) {
  const client = useQueryClient();
  const [pendingAction, setPendingAction] = useState<"approve" | "reject" | null>(null);
  const resolution = useMutation({
    mutationFn: (action: "approve" | "reject") => approvalsApi[action](approval.id),
    onMutate: setPendingAction,
    onError: () => setPendingAction(null),
    onSuccess: (resolved) => {
      client.setQueryData(queryKeys.approvals.detail(approval.id), resolved);
      void client.invalidateQueries({ queryKey: queryKeys.approvals.list(approval.companyId) });
      void client.invalidateQueries({ queryKey: queryKeys.approvals.detail(approval.id) });
      void client.invalidateQueries({ queryKey: queryKeys.attention(approval.companyId) });
    },
  });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <ApprovalCard
        approval={approval}
        requesterAgent={agent ?? null}
        detailLink={`/approvals/${approval.id}`}
        onApprove={() => resolution.mutate("approve")}
        onReject={() => resolution.mutate("reject")}
        pendingAction={pendingAction}
      />
      {resolution.error && <p role="alert" className="text-sm text-destructive">{describeError(resolution.error).body}</p>}
    </div>
  );
}
