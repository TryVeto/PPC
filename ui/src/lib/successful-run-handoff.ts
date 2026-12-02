import type { ActivityEvent, Issue, SuccessfulRunHandoffState } from "@paperclipai/shared";

export const SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION = "issue.successful_run_handoff_required";
export const SUCCESSFUL_RUN_HANDOFF_RESOLVED_ACTION = "issue.successful_run_handoff_resolved";
export const SUCCESSFUL_RUN_HANDOFF_ESCALATED_ACTION = "issue.successful_run_handoff_escalated";
export const SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY =
  "Paperclip needs a disposition before this issue can continue.";
export const SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY =
  "Paperclip could not resolve this issue's missing disposition automatically. The source assignment is unchanged and a board decision is required.";

export function isSuccessfulRunHandoffActivity(action: string) {
  return action === SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION
    || action === SUCCESSFUL_RUN_HANDOFF_RESOLVED_ACTION
    || action === SUCCESSFUL_RUN_HANDOFF_ESCALATED_ACTION;
}

export function isSuccessfulRunHandoffRequired(
  issue: Pick<Issue, "successfulRunHandoff"> & Partial<Pick<Issue, "scheduledRetry">>,
) {
  const handoff = issue.successfulRunHandoff;
  if (handoff?.required !== true) return false;
  // A live continuation (running/queued run or queued wake) means an agent is
  // already on the issue — only complain when nothing is moving. The one
  // carve-out is a not-yet-promoted scheduled retry: the notice stays visible
  // there so the "Retry now" control remains reachable.
  if (!handoff.hasLiveContinuation) return true;
  return issue.scheduledRetry?.status === "scheduled_retry";
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function successfulRunHandoffFromActivity(event: ActivityEvent): SuccessfulRunHandoffState | null {
  if (!isSuccessfulRunHandoffActivity(event.action)) return null;
  const details = event.details ?? {};
  const state = event.action === SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION
    ? "required"
    : event.action === SUCCESSFUL_RUN_HANDOFF_RESOLVED_ACTION
      ? "resolved"
      : "escalated";

  return {
    state,
    required: state === "required",
    hasLiveContinuation: false,
    sourceRunId:
      readString(details.sourceRunId)
      ?? readString(details.source_run_id)
      ?? readString(details.resumeFromRunId)
      ?? event.runId
      ?? null,
    correctiveRunId:
      readString(details.correctiveRunId)
      ?? readString(details.corrective_run_id)
      ?? (state !== "required" ? event.runId : null),
    assigneeAgentId:
      readString(details.assigneeAgentId)
      ?? readString(details.agentId)
      ?? event.agentId
      ?? null,
    detectedProgressSummary:
      readString(details.detectedProgressSummary)
      ?? readString(details.detected_progress_summary)
      ?? null,
    createdAt: event.createdAt,
  };
}

export function isSuccessfulRunHandoffComment(text: string) {
  const trimmed = text.trim();
  return trimmed === SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY
    || /^##\s+(This issue still needs a next step|Run finished without a next step|Successful run missing issue disposition)/i.test(trimmed)
    || isSuccessfulRunHandoffEscalationComment(trimmed);
}

export function isSuccessfulRunHandoffEscalationComment(text: string) {
  const trimmed = text.trim();
  return trimmed === SUCCESSFUL_RUN_HANDOFF_EXHAUSTED_NOTICE_BODY
    || /^Paperclip exhausted the bounded successful-run handoff correction\b/i.test(trimmed);
}

export function successfulRunHandoffActivityTone(action: string) {
  if (action === SUCCESSFUL_RUN_HANDOFF_ESCALATED_ACTION) {
    return {
      className: "border-(--rf-failed)/35 bg-(--rf-failed-bg) text-(--rf-failed)",
      iconClassName: "text-(--rf-failed)",
    };
  }
  if (action === SUCCESSFUL_RUN_HANDOFF_REQUIRED_ACTION) {
    return {
      className: "border-(--rf-held)/40 bg-(--rf-held-bg) text-(--rf-held)",
      iconClassName: "text-(--rf-held)",
    };
  }
  return {
    className: "border-border/60 text-muted-foreground",
    iconClassName: "text-muted-foreground",
  };
}
