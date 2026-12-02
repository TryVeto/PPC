import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "../issue-queued-comment-queue.js";
import { deriveCommentId, extractWakeCommentIds } from "../../modules/run-dispatch/domain/wake-context.js";
import { parseObject } from "../../adapters/utils.js";
import { logActivity, type ActivityPublication } from "../activity-log.js";
import { notifyChatRunMilestones } from "../chat-run-milestone-notifications.js";
import { notifyInstructionCollection } from "../instruction-collection-notifications.js";
import { notifyExternalAgentSettlement } from "../../modules/external-agents/index.js";
import { notifyCancelledWorkspacePreservation } from "../cancelled-workspace-preservation-notifications.js";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { type issueService, type IssuePostCommitAction } from "../issues.js";
import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  activityLog, agentWakeupRequests, externalObjects, heartbeatRuns, issueComments,
  issues, issueThreadInteractions, issueWorkProducts, linearIssueSyncs, routineRuns, routines, type Db,
} from "@paperclipai/db";
import { notifyUnsafeWorkspaceExportRunChange } from "../unsafe-workspace-export-notifications.js";
import { extractGitHubPullRequestReferences } from "../github-pull-request-merge.js";
import { findWorkpad, isBlockedWorkpad, routeIssueState, type RoutingPullRequest } from "./issue-state-routing.js";

type Issue = typeof issues.$inferSelect;
type Run = typeof heartbeatRuns.$inferSelect;
const activeStatuses = ["todo", "in_progress"];

export async function hasIssueStateRouting(db: Db, companyId: string, issueId: string) {
  const [enabled] = await db.select({ id: routines.id }).from(routines).where(and(
    eq(routines.companyId, companyId), eq(routines.issueStateRouting, true),
    sql`exists (
      with recursive ancestors(id, parent_id, origin_kind, origin_id, origin_run_id) as (
        select id, parent_id, origin_kind, origin_id, origin_run_id from issues
          where id = ${issueId} and company_id = ${companyId}
        union
        select parent.id, parent.parent_id, parent.origin_kind, parent.origin_id, parent.origin_run_id
          from issues parent join ancestors child on parent.id = child.parent_id
          where parent.company_id = ${companyId}
      )
      select 1 from ancestors
        where origin_kind = 'routine_execution' and (
          origin_id = ${routines.id}::text
          or exists (select 1 from ${routineRuns}
            where ${routineRuns.companyId} = ${companyId} and ${routineRuns.routineId} = ${routines.id}
              and ${routineRuns.id}::text = ancestors.origin_run_id)
        )
    )`,
  )).limit(1);
  return Boolean(enabled);
}

async function readWorkpads(db: Db, issue: Pick<Issue, "id" | "companyId" | "assigneeAgentId">) {
  const comments = await db.select({
    id: issueComments.id, body: issueComments.body, updatedAt: issueComments.updatedAt,
    authorAgentId: sql<string>`coalesce(${issueComments.authorAgentId}, ${issueComments.derivedAuthorAgentId})`,
  }).from(issueComments).where(and(
    eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id), isNull(issueComments.deletedAt),
    or(isNotNull(issueComments.authorAgentId), isNotNull(issueComments.derivedAuthorAgentId)),
  ));
  return { comments, workpad: findWorkpad(comments, issue.assigneeAgentId) };
}

export async function isIssueWaitingOnSebastian(db: Db, issue: Pick<Issue, "id" | "companyId" | "status" | "assigneeAgentId">) {
  if (issue.status !== "in_review" || !await hasIssueStateRouting(db, issue.companyId, issue.id)) return false;
  const { workpad } = await readWorkpads(db, issue);
  return Boolean(workpad && isBlockedWorkpad(workpad.firstLine));
}

async function readPullRequests(db: Db, issue: Issue, workpadBody: string | undefined): Promise<RoutingPullRequest[]> {
  const products = await db.select().from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, issue.companyId), eq(issueWorkProducts.issueId, issue.id),
    eq(issueWorkProducts.type, "pull_request"),
  ));
  const references = extractGitHubPullRequestReferences([workpadBody, ...products.flatMap(product => {
    const metadata = product.metadata;
    const repo = metadata?.repo ?? metadata?.repository;
    return [product.url, metadata?.url, typeof repo === "string" && typeof metadata?.number === "number"
      ? `${repo}#${metadata.number}` : null];
  })]);
  const ids = references.map(ref => `${ref.owner}/${ref.repo}#pull/${ref.number}`.toLowerCase());
  const snapshots = ids.length ? await db.select().from(externalObjects).where(and(
    eq(externalObjects.companyId, issue.companyId), eq(externalObjects.providerKey, "github"),
    eq(externalObjects.objectType, "pull_request"),
    inArray(sql`lower(${externalObjects.externalId})`, ids),
  )) : [];
  return [
    ...snapshots.map(pr => ({
      name: pr.sanitizedCanonicalUrl ?? pr.displayKey ?? pr.externalId,
      state: pr.statusKey,
      mergeable: pr.data.mergeable === true,
      checksPassing: pr.data.mergeStateStatus === "clean"
        && pr.nextRefreshAt !== null && pr.nextRefreshAt > new Date()
        && (!pr.lastErrorAt || (pr.lastResolvedAt !== null && pr.lastResolvedAt >= pr.lastErrorAt)),
    })),
    ...products.map(pr => ({
      name: pr.url ?? pr.title,
      state: pr.status === "merged" || pr.metadata?.state === "merged" ? "merged" : null,
    })),
  ];
}

const statusFrom = sql<string | null>`coalesce(${activityLog.details}->'changes'->'status'->>'from',
  ${activityLog.details}->'_previous'->>'status', ${activityLog.details}->>'previousStatus')`;
const statusTo = sql<string | null>`coalesce(${activityLog.details}->'changes'->'status'->>'to', ${activityLog.details}->>'status')`;

async function isHumanIssueMessage(db: Db, issue: Issue, run: Run, wake: typeof agentWakeupRequests.$inferSelect | undefined) {
  const context = run.contextSnapshot ?? {};
  const payload = wake?.payload ?? {};
  const interactionId = context.interactionId ?? payload.interactionId;
  if (wake?.requestedByActorType === "user" && wake.requestedByActorId && typeof interactionId === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(interactionId)) {
    const [answer] = await db.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
      eq(issueThreadInteractions.id, interactionId), eq(issueThreadInteractions.companyId, issue.companyId),
      eq(issueThreadInteractions.issueId, issue.id), eq(issueThreadInteractions.resolvedByUserId, wake.requestedByActorId),
      isNull(issueThreadInteractions.resolvedByAgentId),
    )).limit(1);
    if (answer) return true;
  }
  const ids = [deriveCommentId(context, payload), ...extractWakeCommentIds(context), ...extractWakeCommentIds(payload),
    ...queuedCommentIdsFromRunContext(context), ...queuedCommentIdsFromWakePayload(payload)]
    .filter((id): id is string => typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id));
  if (!ids.length) return false;
  const humanWakes = await db.select({ actorId: agentWakeupRequests.requestedByActorId })
    .from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.runId, run.id),
      eq(agentWakeupRequests.status, "coalesced"), eq(agentWakeupRequests.requestedByActorType, "user"),
    ));
  const actorIds = [wake?.requestedByActorType === "user" ? wake.requestedByActorId : null, ...humanWakes.map(row => row.actorId)]
    .filter((id): id is string => Boolean(id));
  if (!actorIds.length) return false;
  const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    inArray(issueComments.id, ids), eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id),
    inArray(issueComments.authorUserId, actorIds), isNull(issueComments.authorAgentId),
    isNull(issueComments.derivedAuthorAgentId), isNull(issueComments.deletedAt),
  )).limit(1);
  return Boolean(comment);
}

async function readIssueStateRoutingDecision(
  db: Db, issue: Issue, run: Run, wake: typeof agentWakeupRequests.$inferSelect | undefined,
) {
  const status = issue.status;
  if (!["in_review", ...activeStatuses].includes(status)) {
    return routeIssueState({ status, workpad: null, wakeSource: "other" });
  }
  const { workpad, comments } = await readWorkpads(db, issue);
  if (status === "in_review") {
    const humanMessage = await isHumanIssueMessage(db, issue, run, wake);
    return routeIssueState({ status, workpad, wakeSource: humanMessage ? "human_message" : "other" });
  }
  const transitions = db.select({ from: statusFrom, to: statusTo, actorType: activityLog.actorType, at: activityLog.createdAt })
    .from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.updated"),
      sql`${statusFrom} is not null and ${statusTo} is not null and ${statusFrom} <> ${statusTo}`,
    )).$dynamic();
  const [[latestStatusChange], [lastReview], [linear], pullRequests] = await Promise.all([
    transitions.orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1),
    db.select({ at: activityLog.createdAt }).from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.updated"), sql`${statusTo} = 'in_review' and ${statusFrom} <> 'in_review'`,
    )).orderBy(desc(activityLog.createdAt)).limit(1),
    db.select({ base: linearIssueSyncs.base }).from(linearIssueSyncs).where(and(
      eq(linearIssueSyncs.companyId, issue.companyId), eq(linearIssueSyncs.issueId, issue.id),
    )).limit(1),
    workpad?.checks.length && workpad.checks.every(Boolean) && !isBlockedWorkpad(workpad.firstLine)
      ? readPullRequests(db, issue, comments.find(comment => comment.id === workpad.id)?.body)
      : [],
  ]);
  const [finished] = latestStatusChange?.actorType === "user" && latestStatusChange.from === "in_review"
    ? await db.select({ at: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, issue.companyId), isNotNull(heartbeatRuns.startedAt),
        gte(heartbeatRuns.finishedAt, latestStatusChange.at),
        or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`),
      )).orderBy(desc(heartbeatRuns.finishedAt)).limit(1)
    : [];
  const linearState = linear?.base.status as { remoteStateName?: string } | undefined;
  return routeIssueState({ status, workpad, pullRequests, wakeSource: "other", latestStatusChange,
    lastReviewAt: lastReview?.at, lastRunFinishedAt: finished?.at ?? undefined, linearStateName: linearState?.remoteStateName });
}


export async function applyIssueStateRoutingAtClaim(tx: Db, input: {
  run: Run;
  issueId: string;
  updateIssue: ReturnType<typeof issueService>["updateForCompany"];
  publications: ActivityPublication[];
  postCommitActions: IssuePostCommitAction[];
}) {
  const { run, issueId: routingIssueId, updateIssue, publications, postCommitActions } = input;
  const [issue] = await tx.select().from(issues).where(and(
    eq(issues.id, routingIssueId), eq(issues.companyId, run.companyId),
  )).for("update");
  if (!issue) return null;
  const [wake] = run.wakeupRequestId ? await tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId),
    eq(agentWakeupRequests.agentId, run.agentId),
  )).for("update") : [];
  const [current] = await tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.status, "queued"),
  )).for("update");
  if (!current) return null;
  const decision = await readIssueStateRoutingDecision(tx, issue, current, wake);
  if (decision.action === "start") {
    const snapshot = { ...parseObject(current.contextSnapshot) };
    delete snapshot.issueStateRouting;
    if (decision.contextNote) snapshot.issueStateRouting = {
      note: decision.contextNote, rework: decision.rework === true,
      waitingOnSebastian: decision.waitingOnSebastian === true,
    };
    await tx.update(heartbeatRuns).set({
      contextSnapshot: snapshot,
      resultJson: { ...parseObject(current.resultJson), issueStateRouting: {
        checkoutTodo: issue.status === "todo",
        rework: decision.rework === true,
        reviewReply: issue.status === "in_review",
      } },
    }).where(eq(heartbeatRuns.id, current.id));
    return { action: "start" as const, statusVersion: issue.statusVersion };
  }
  if (decision.action === "short_circuit") {
    if (issue.assigneeAgentId !== current.agentId) return { action: "start" as const, statusVersion: issue.statusVersion };
    const owners = [issue.executionRunId, issue.checkoutRunId].filter((id): id is string => Boolean(id && id !== current.id));
    const [owner] = owners.length ? await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.id, owners),
      inArray(heartbeatRuns.status, ["running", "queued", "scheduled_retry"]),
    )).limit(1) : [];
    if (owner) return null;
    const updated = await updateIssue(issue.id, issue.companyId,
      { status: decision.nextStatus, executionState: null }, tx, publications, postCommitActions);
    if (!updated) return null;
    await logActivity(tx, {
      companyId: issue.companyId, actorType: "system", actorId: "system",
      action: "issue.updated", entityType: "issue", entityId: issue.id,
      details: { status: decision.nextStatus, _previous: { status: issue.status },
        source: "issue_state_routing", reason: decision.reason, pullRequest: decision.pullRequest },
    }, publications);
  }
  const now = new Date();
  const errorCode = decision.action === "short_circuit" ? "issue_work_already_finished"
    : decision.waitingOnSebastian ? "issue_waiting_on_sebastian" : "issue_state_routing_skipped";
  await notifyChatRunMilestones(tx, { companyId: run.companyId, runId: run.id, issueId: issue.id });
  await notifyInstructionCollection(tx, { companyId: run.companyId, runId: run.id });
  await notifyExternalAgentSettlement(tx, { companyId: run.companyId, runId: run.id });
  await notifyCancelledWorkspacePreservation(tx, { companyId: run.companyId, runId: run.id });
  await notifyExecutionRunWork(tx, { companyId: run.companyId, agentId: run.agentId, runId: run.id });
  await notifyUnsafeWorkspaceExportRunChange(tx, current);
  const [cancelled] = await tx.update(heartbeatRuns).set({
    status: "cancelled", finishedAt: now, updatedAt: now, error: decision.reason, errorCode,
  }).where(eq(heartbeatRuns.id, current.id)).returning();
  if (wake) await tx.update(agentWakeupRequests).set({
    status: "skipped", reason: errorCode, error: decision.reason, finishedAt: now, updatedAt: now,
  }).where(eq(agentWakeupRequests.id, wake.id));
  return { action: "skip" as const, cancelled };
}
