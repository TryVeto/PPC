import type { Approval, AttentionItem } from "@paperclipai/shared";
import type { DecisionListItem } from "@/api/decisions";
import type { InboxThread } from "@/components/inbox-symphony/inbox-threads";
import type { ApprovalQueueEntry } from "./approval-queue";

export type InboxRequest =
  | { kind: "approval"; key: string; entry: ApprovalQueueEntry }
  | { kind: "decision"; key: string; thread: InboxThread };

/** Compare complete JSON content, including nested action parameters. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, part: unknown) => {
    if (part === null || typeof part !== "object" || Array.isArray(part)) return part;
    return Object.fromEntries(Object.entries(part).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

function requestIdentity(
  request: InboxRequest,
  boardById: ReadonlyMap<string, Approval>,
  decisionById: ReadonlyMap<string, DecisionListItem>,
): string | null {
  if (request.kind === "decision") {
    const decision = decisionById.get(request.thread.item?.subject.id ?? "");
    if (decision?.status !== "open" || !decision.originIssueId) return null;
    return canonicalJson([
      "decision", decision.companyId, decision.originIssueId, decision.title, decision.body,
      decision.options, decision.inputs, decision.targetSnapshots, decision.targetChanged, decision.continuationPolicy,
      decision.continuationPolicy === "wake_origin_agent" ? decision.originAgentId : null,
    ]);
  }

  const { entry } = request;
  if (entry.kind === "tool") {
    const { request: action, toolName, connectionId } = entry.item;
    return action.canonicalArgumentsHash && connectionId ? canonicalJson([
      "tool", action.companyId, connectionId, toolName, action.issueId, action.canonicalArgumentsHash,
    ]) : null;
  }

  if (entry.kind === "attention" && entry.item.sourceKind !== "approval") return null;
  const approval = entry.kind === "board" ? entry.item : boardById.get(entry.item.subject.id);
  if (!approval || !Object.keys(approval.payload ?? {}).length) return null;
  const taskId = entry.kind === "attention" ? entry.item.subject.metadata?.issueId ?? null : null;
  const identity = canonicalJson(["approval", approval.companyId, approval.type, taskId, approval.payload]);
  // A masked action may look identical even when its underlying arguments differ.
  return identity.includes("***REDACTED***") ? null : identity;
}

/**
 * The company-wide queue includes dismissed cards and obligation evidence.
 * Apply the personal Inbox placement only to the viewer's internal entries.
 */
export function inboxPendingApprovalEntries(
  entries: readonly ApprovalQueueEntry[],
  attention: readonly AttentionItem[],
  personalThreads: readonly InboxThread[],
  userId: string | null,
): ApprovalQueueEntry[] {
  const byId = new Map(attention.map((item) => [item.id, item]));
  const visibleLeadIds = new Set(personalThreads.map((thread) => thread.item?.id));
  return entries.filter((entry) => {
    if (entry.kind !== "attention" || !userId) return true;
    const item = entry.item;
    if (item.audience.kind !== "user" || item.audience.userId !== userId) return true;
    if (item.obligationLeadId && item.obligationLeadId !== item.id) {
      const lead = byId.get(item.obligationLeadId);
      if (lead?.dismissal?.isActive || visibleLeadIds.has(item.obligationLeadId)) return false;
      if (lead) return true;
    }
    return !item.dismissal?.isActive;
  });
}

export function groupInboxRequests(
  approvals: readonly ApprovalQueueEntry[],
  decisions: readonly InboxThread[],
  board: readonly Approval[],
  openDecisions: readonly DecisionListItem[],
): InboxRequest[][] {
  const boardById = new Map(board.map((item) => [item.id, item]));
  const decisionById = new Map(openDecisions.map((item) => [item.id, item]));
  const groups: InboxRequest[][] = [];
  const byIdentity = new Map<string, InboxRequest[]>();
  const add = (request: InboxRequest) => {
    const identity = requestIdentity(request, boardById, decisionById);
    const existing = identity === null ? undefined : byIdentity.get(identity);
    if (existing) {
      existing.push(request);
      return;
    }
    const group = [request];
    groups.push(group);
    if (identity !== null) byIdentity.set(identity, group);
  };
  for (const entry of approvals) add({ kind: "approval", key: entry.key, entry });
  for (const thread of decisions) add({ kind: "decision", key: `decision:${thread.id}`, thread });
  return groups;
}

export function inboxApprovalThreadKey(entry: ApprovalQueueEntry): string | null {
  if (entry.kind === "board") return `approval:${entry.item.id}`;
  if (entry.kind === "attention") return `${entry.item.sourceKind}:${entry.item.subject.id}`;
  const id = entry.item.request.interactionId;
  return id ? `issue_thread_interaction:${id}` : null;
}
