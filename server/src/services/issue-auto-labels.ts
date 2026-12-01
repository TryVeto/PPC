import { and, count, desc, eq, gte, inArray, isNull, max, notExists, sql } from "drizzle-orm";
import { issueAutoLabels, issueLabels, issues, labels, projects, type Db } from "@paperclipai/db";
import type { DecisionRequest, DecisionResult, IssueAutoLabelResult, IssueAutoLabelStatus, LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { decisionModelService, defineDecisionFeature, type DecisionContext } from "./decision-models.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";

/** Jev reads each new task and adds the labels whose descriptions fit it. */
export const issueAutoLabelFeature = defineDecisionFeature("issue_labels.auto_assign", { background: true });

export const AUTO_LABEL_THRESHOLD = 0.6;
const QUESTIONS_PER_DECISION = 20;
const MAX_TASK_TEXT = 6_000;

type Decide = (context: DecisionContext, request: DecisionRequest, signal?: AbortSignal) => Promise<DecisionResult>;

export interface AutoLabelCandidate {
  id: string;
  name: string;
  description: string | null;
  groupName: string | null;
  groupDescription: string | null;
}

/** Leaf labels Jev may apply: auto-apply on, and not a group that holds other labels. */
export function autoLabelCandidates(rows: Array<{
  id: string; name: string; description: string | null; parentId: string | null; autoApply: boolean;
}>): AutoLabelCandidate[] {
  const byId = new Map(rows.map(row => [row.id, row]));
  const groupIds = new Set(rows.flatMap(row => (row.parentId ? [row.parentId] : [])));
  return rows
    .filter(row => row.autoApply && !groupIds.has(row.id))
    .filter(row => !row.parentId || byId.get(row.parentId)?.autoApply !== false)
    .map(row => {
      const group = row.parentId ? byId.get(row.parentId) ?? null : null;
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        groupName: group?.name ?? null,
        groupDescription: group?.description ?? null,
      };
    });
}

export function autoLabelQuestion(candidate: AutoLabelCandidate) {
  const title = candidate.groupName ? `${candidate.groupName} / ${candidate.name}` : candidate.name;
  const parts = [`Should this task carry the label "${title}"?`];
  if (candidate.groupDescription) parts.push(`The group "${candidate.groupName}" means: ${candidate.groupDescription}`);
  if (candidate.description) parts.push(`The label means: ${candidate.description}`);
  parts.push("Answer yes only when the label clearly describes what this task is about.");
  return parts.join("\n");
}

function truncate(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function issueAutoLabelService(db: Db, options: { decide?: Decide } = {}) {
  const decide: Decide = options.decide ?? ((context, request, signal) => decisionModelService(db).decide(context, request, signal));

  async function labelIssue(
    companyId: string,
    issueId: string,
    opts: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<IssueAutoLabelResult> {
    if (!opts.force) {
      const [done] = await db.select({ issueId: issueAutoLabels.issueId }).from(issueAutoLabels)
        .where(eq(issueAutoLabels.issueId, issueId));
      if (done) return { status: "skipped", labelIds: [], reason: "already_labeled" };
    }
    const [issue] = await db
      .select({
        id: issues.id, title: issues.title, description: issues.description, projectId: issues.projectId,
        hiddenAt: issues.hiddenAt, projectName: projects.name,
      })
      .from(issues)
      .leftJoin(projects, eq(projects.id, issues.projectId))
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    if (!issue || issue.hiddenAt) return { status: "skipped", labelIds: [], reason: "not_found" };

    const labelRows = await db
      .select({ id: labels.id, name: labels.name, description: labels.description, parentId: labels.parentId, autoApply: labels.autoApply })
      .from(labels)
      .where(eq(labels.companyId, companyId));
    const candidates = autoLabelCandidates(labelRows);
    if (candidates.length === 0) return { status: "skipped", labelIds: [], reason: "no_labels" };

    const state = {
      task: {
        title: issue.title,
        description: issue.description ? truncate(issue.description, MAX_TASK_TEXT) : null,
        project: issue.projectName ?? null,
      },
    };
    const chosen: string[] = [];
    let invocationId: string | null = null;
    for (let i = 0; i < candidates.length; i += QUESTIONS_PER_DECISION) {
      const batch = candidates.slice(i, i + QUESTIONS_PER_DECISION);
      const questions = Object.fromEntries(batch.map((candidate, index) => [
        `label_${index}`, { type: "boolean" as const, instructions: autoLabelQuestion(candidate) },
      ]));
      const result = await decide(
        { companyId, feature: issueAutoLabelFeature, actor: { type: "system" }, issueId: issue.id },
        { state, questions },
        opts.signal,
      );
      if (result.status === "unavailable") return { status: "unavailable", labelIds: [], reason: result.reason };
      if (result.status === "failed") return { status: "failed", labelIds: [], reason: result.errorCode };
      invocationId ??= result.invocationId;
      batch.forEach((candidate, index) => {
        const answer = result.answers[`label_${index}`];
        if (answer?.type === "boolean" && answer.probability >= AUTO_LABEL_THRESHOLD) chosen.push(candidate.id);
      });
    }

    // Only add labels: people's own picks and removals are never undone here.
    const existing = await db.select({ labelId: issueLabels.labelId }).from(issueLabels).where(eq(issueLabels.issueId, issue.id));
    const existingIds = new Set(existing.map(row => row.labelId));
    const added = chosen.filter(id => !existingIds.has(id));
    if (added.length > 0) {
      await db.insert(issueLabels).values(added.map(labelId => ({ issueId: issue.id, labelId, companyId })))
        .onConflictDoNothing();
    }
    const status = chosen.length > 0 ? "labeled" as const : "none" as const;
    const row = { issueId: issue.id, companyId, status, labelIds: added, decisionInvocationId: invocationId, createdAt: new Date() };
    await db.insert(issueAutoLabels).values(row)
      .onConflictDoUpdate({ target: issueAutoLabels.issueId, set: { status, labelIds: added, decisionInvocationId: invocationId, createdAt: row.createdAt } });
    if (added.length > 0) {
      await logActivity(db, {
        companyId,
        actorType: "system",
        actorId: "jev-labels",
        action: "issue.labels_auto_assigned",
        entityType: "issue",
        entityId: issue.id,
        details: { labelIds: added },
      });
    }
    return { status, labelIds: added };
  }

  async function status(companyId: string): Promise<IssueAutoLabelStatus> {
    const availability = await decisionModelService(db).availability({
      companyId, feature: issueAutoLabelFeature, actor: { type: "system" },
    });
    const [summary] = await db
      .select({ labeledCount: count(), lastLabeledAt: max(issueAutoLabels.createdAt) })
      .from(issueAutoLabels)
      .where(and(eq(issueAutoLabels.companyId, companyId), eq(issueAutoLabels.status, "labeled")));
    return {
      available: availability.available,
      reason: availability.available ? null : availability.reason,
      labeledCount: Number(summary?.labeledCount ?? 0),
      lastLabeledAt: summary?.lastLabeledAt ? new Date(summary.lastLabeledAt).toISOString() : null,
    };
  }

  /** Recent tasks Jev hasn't looked at yet, newest first. */
  async function unlabeledIssueIds(companyId: string | null, limit: number, since?: Date) {
    const rows = await db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(and(
        companyId ? eq(issues.companyId, companyId) : undefined,
        isNull(issues.hiddenAt),
        since ? gte(issues.createdAt, since) : undefined,
        notExists(db.select({ one: sql`1` }).from(issueAutoLabels).where(eq(issueAutoLabels.issueId, issues.id))),
      ))
      .orderBy(desc(issues.createdAt))
      .limit(limit);
    return rows;
  }

  async function companiesWithAutoLabels() {
    const rows = await db.selectDistinct({ companyId: labels.companyId }).from(labels).where(eq(labels.autoApply, true));
    return rows.map(row => row.companyId);
  }

  return { labelIssue, status, unlabeledIssueIds, companiesWithAutoLabels };
}

type AutoLabelQueue = {
  enqueue: (companyId: string, issueId: string) => boolean;
  size: () => number;
};

let activeQueue: AutoLabelQueue | null = null;

/** Queue tasks for Jev. Returns how many were queued, or null when the labeler isn't running. */
export async function queueAutoLabelBackfill(db: Db, companyId: string, limit: number) {
  if (!activeQueue) return null;
  const rows = await issueAutoLabelService(db).unlabeledIssueIds(companyId, limit);
  let queued = 0;
  for (const row of rows) if (activeQueue.enqueue(row.companyId, row.id)) queued += 1;
  return queued;
}

export function startIssueAutoLabeler(
  db: Db,
  options: { isPaused?: () => boolean; concurrency?: number; decide?: Decide } = {},
) {
  const service = issueAutoLabelService(db, { decide: options.decide });
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const pending: Array<{ companyId: string; issueId: string }> = [];
  const queued = new Set<string>();
  const unavailableCompanies = new Map<string, number>();
  let running = 0;
  let stopped = false;

  function pump() {
    while (!stopped && running < concurrency && pending.length > 0) {
      if (options.isPaused?.()) {
        setTimeout(pump, 30_000).unref?.();
        return;
      }
      const next = pending.shift()!;
      running += 1;
      void (async () => {
        try {
          // Skip quickly while a company has Jev off, so a burst of tasks doesn't retry each one.
          const until = unavailableCompanies.get(next.companyId);
          if (until && until > Date.now()) return;
          const result = await service.labelIssue(next.companyId, next.issueId);
          if (result.status === "unavailable") unavailableCompanies.set(next.companyId, Date.now() + 5 * 60_000);
          else unavailableCompanies.delete(next.companyId);
        } catch (err) {
          logger.warn({ err, issueId: next.issueId }, "auto-labeling a task failed");
        } finally {
          queued.delete(next.issueId);
          running -= 1;
          pump();
        }
      })();
    }
  }

  const queue: AutoLabelQueue = {
    enqueue(companyId, issueId) {
      if (stopped || queued.has(issueId)) return false;
      queued.add(issueId);
      pending.push({ companyId, issueId });
      pump();
      return true;
    },
    size: () => pending.length + running,
  };
  activeQueue = queue;

  const unsubscribe = subscribeAllCompanyLiveEvents((event: LiveEvent) => {
    if (event.type !== "activity.logged") return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (payload.action !== "issue.created" || typeof payload.entityId !== "string") return;
    // Let the creator finish writing the task before Jev reads it.
    const issueId = payload.entityId;
    setTimeout(() => queue.enqueue(event.companyId, issueId), 5_000).unref?.();
  });

  // Catch up on tasks created while the server was down.
  void (async () => {
    try {
      const companyIds = await service.companiesWithAutoLabels();
      if (companyIds.length === 0) return;
      const since = new Date(Date.now() - 24 * 60 * 60_000);
      const rows = await db
        .select({ id: issues.id, companyId: issues.companyId })
        .from(issues)
        .where(and(
          inArray(issues.companyId, companyIds),
          isNull(issues.hiddenAt),
          gte(issues.createdAt, since),
          notExists(db.select({ one: sql`1` }).from(issueAutoLabels).where(eq(issueAutoLabels.issueId, issues.id))),
        ))
        .orderBy(desc(issues.createdAt))
        .limit(100);
      for (const row of rows) queue.enqueue(row.companyId, row.id);
    } catch (err) {
      logger.warn({ err }, "auto-label catch-up failed");
    }
  })();

  return () => {
    stopped = true;
    if (activeQueue === queue) activeQueue = null;
    unsubscribe();
  };
}
