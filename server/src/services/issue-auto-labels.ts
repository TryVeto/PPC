import { and, count, desc, eq, gte, inArray, isNull, max, notExists, sql } from "drizzle-orm";
import { issueAutoLabels, issueLabels, issues, labels, projects, type Db } from "@paperclipai/db";
import type { DecisionRequest, DecisionResult, IssueAutoLabelResult, IssueAutoLabelStatus, LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { decisionModelService, defineDecisionFeature, type DecisionContext } from "./decision-models.js";
import { subscribeAllCompanyLiveEvents } from "./live-events.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { registerIdleLocalWorkProbe, type IdleLocalWork } from "./idle-local-work.js";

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

  /** Recent tasks Jev hasn't looked at, in companies with labels Jev may add, newest first. */
  async function recentUnlabeledIssues(since: Date, limit: number) {
    const companyIds = await companiesWithAutoLabels();
    if (companyIds.length === 0) return [];
    return db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(and(
        inArray(issues.companyId, companyIds),
        isNull(issues.hiddenAt),
        gte(issues.createdAt, since),
        notExists(db.select({ one: sql`1` }).from(issueAutoLabels).where(eq(issueAutoLabels.issueId, issues.id))),
      ))
      .orderBy(desc(issues.createdAt))
      .limit(limit);
  }

  return { labelIssue, status, unlabeledIssueIds, companiesWithAutoLabels, recentUnlabeledIssues };
}

/** Let the creator finish writing a new task before Jev reads it. */
const SETTLE_DELAY_MS = 5_000;
/** Retry delay while the coordinator can't run us (idle drain, standby). */
const PAUSED_RETRY_MS = 30_000;
/** First retry after a temporary outage; it doubles per failure up to the max. */
const OUTAGE_RETRY_MS = 5 * 60_000;
const MAX_OUTAGE_RETRY_MS = 60 * 60_000;
const ERROR_RETRY_MS = 60_000;
const MAX_ERROR_ATTEMPTS = 3;
const CATCH_UP_WINDOW_MS = 24 * 60 * 60_000;
const CATCH_UP_LIMIT = 100;
/**
 * Reasons that clear without anyone changing a setting: a connection comes
 * back, a budget period resets. Tasks stay queued and retry at a deadline.
 * Every other reason needs a person to turn something on; those tasks stay
 * unlabeled in the database and are picked up by backfill or startup catch-up.
 */
const TEMPORARY_UNAVAILABLE_REASONS = new Set(["connection_unavailable", "budget_blocked"]);

type AutoLabelQueue = {
  /** Returns true when the task is waiting for Jev after this call. */
  enqueue: (companyId: string, issueId: string, options?: { delayMs?: number; retryNow?: boolean }) => boolean;
  size: () => number;
};

let activeQueue: AutoLabelQueue | null = null;

/** Queue tasks for Jev. Returns how many are queued, or null when the labeler isn't running. */
export async function queueAutoLabelBackfill(db: Db, companyId: string, limit: number) {
  if (!activeQueue) return null;
  const rows = await issueAutoLabelService(db).unlabeledIssueIds(companyId, limit);
  let queued = 0;
  // A person asked for this, so a company waiting out an outage tries again now.
  for (const row of rows) if (activeQueue.enqueue(row.companyId, row.id, { retryNow: true })) queued += 1;
  return queued;
}

type LabelerService = Pick<ReturnType<typeof issueAutoLabelService>, "labelIssue" | "recentUnlabeledIssues">;

/**
 * Jev's labeler runs on the shared delivery coordinator. New tasks arrive by
 * live event, wait out a short settle delay as a registered deadline, and are
 * labeled in one tracked run. A temporary outage keeps the company's tasks and
 * registers its retry deadline. With nothing queued the worker has no deadline
 * and makes no queries. The `issue_auto_labels` rows are the durable truth:
 * startup reconstructs recent unlabeled tasks from them.
 */
export function startIssueAutoLabeler(
  db: Db,
  options: {
    coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">;
    canRun?: () => boolean;
    concurrency?: number;
    decide?: Decide;
    service?: LabelerService;
    subscribe?: (listener: (event: LiveEvent) => void) => () => void;
  },
) {
  const service: LabelerService = options.service ?? issueAutoLabelService(db, { decide: options.decide });
  const canRun = options.canRun ?? (() => true);
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const entries = new Map<string, { companyId: string; dueAt: number; attempts: number }>();
  const outages = new Map<string, { until: number; failures: number }>();
  let needsCatchUp = true;
  let running = 0;
  let stopped = false;

  const readyAt = (entry: { companyId: string; dueAt: number }) =>
    Math.max(entry.dueAt, outages.get(entry.companyId)?.until ?? 0);
  const dueIssueIds = (now: number) =>
    Array.from(entries).filter(([, entry]) => readyAt(entry) <= now).map(([issueId]) => issueId);

  function dropCompany(companyId: string) {
    for (const [issueId, entry] of entries) if (entry.companyId === companyId) entries.delete(issueId);
  }

  function recordOutage(companyId: string) {
    const now = Date.now();
    const current = outages.get(companyId);
    // Tasks already in flight when the outage began don't stretch the backoff.
    if (current && current.until > now) return;
    const failures = (current?.failures ?? 0) + 1;
    outages.set(companyId, { until: now + Math.min(OUTAGE_RETRY_MS * 2 ** (failures - 1), MAX_OUTAGE_RETRY_MS), failures });
  }

  async function labelOne(issueId: string, signal: AbortSignal) {
    const entry = entries.get(issueId);
    // Another task's result may have started this company's outage backoff.
    if (!entry || readyAt(entry) > Date.now()) return;
    running += 1;
    try {
      const result = await service.labelIssue(entry.companyId, issueId, { signal });
      if (signal.aborted) return;
      if (result.status === "unavailable") {
        if (TEMPORARY_UNAVAILABLE_REASONS.has(String(result.reason ?? ""))) recordOutage(entry.companyId);
        else dropCompany(entry.companyId);
        return;
      }
      outages.delete(entry.companyId);
      if (entries.get(issueId) === entry) entries.delete(issueId);
    } catch (err) {
      if (signal.aborted) return;
      logger.warn({ err, issueId }, "auto-labeling a task failed");
      if (entries.get(issueId) !== entry) return;
      if (entry.attempts + 1 >= MAX_ERROR_ATTEMPTS) entries.delete(issueId);
      else entries.set(issueId, { ...entry, attempts: entry.attempts + 1, dueAt: Date.now() + ERROR_RETRY_MS * 2 ** entry.attempts });
    } finally {
      running -= 1;
    }
  }

  const worker = options.coordinator.register(DELIVERY_QUEUES.issueAutoLabels, {
    retryMs: PAUSED_RETRY_MS,
    async run(signal) {
      if (stopped || !canRun()) return;
      if (needsCatchUp) {
        // Catch up on tasks created while the server was down. A failure
        // throws, and the coordinator retries this at its retry deadline.
        const rows = await service.recentUnlabeledIssues(new Date(Date.now() - CATCH_UP_WINDOW_MS), CATCH_UP_LIMIT);
        for (const row of rows) {
          if (!entries.has(row.id)) entries.set(row.id, { companyId: row.companyId, dueAt: Date.now(), attempts: 0 });
        }
        needsCatchUp = false;
      }
      const issueIds = dueIssueIds(Date.now());
      let next = 0;
      const lane = async () => {
        while (!signal.aborted && !stopped && next < issueIds.length) await labelOne(issueIds[next++]!, signal);
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, issueIds.length) }, lane));
    },
    hasPending: async () => !stopped && canRun() && (needsCatchUp || dueIssueIds(Date.now()).length > 0),
    nextRunAt: () => {
      if (stopped) return null;
      let next: number | null = needsCatchUp ? Date.now() : null;
      for (const entry of entries.values()) {
        const at = readyAt(entry);
        if (next === null || at < next) next = at;
      }
      if (next === null) return null;
      // Work that is due but can't run now waits for the paused retry, never a tight loop.
      return canRun() ? next : Math.max(next, Date.now() + PAUSED_RETRY_MS);
    },
    onStop: () => { stopped = true; },
  });

  /**
   * Idle admission: due or running work blocks sleep. Tasks waiting out an
   * outage don't, because their retry is a maintenance hint over durable
   * rows that startup catch-up restores.
   */
  function idleWork(): IdleLocalWork {
    if (stopped) return "none";
    if (needsCatchUp || running > 0) return "present";
    for (const entry of entries.values()) {
      const outage = outages.get(entry.companyId);
      if (!outage || outage.until <= Date.now()) return "present";
    }
    return "none";
  }
  const unregisterProbe = registerIdleLocalWorkProbe(idleWork);

  const queue: AutoLabelQueue = {
    enqueue(companyId, issueId, enqueueOptions = {}) {
      if (stopped) return false;
      const now = Date.now();
      if (enqueueOptions.retryNow) outages.delete(companyId);
      const existing = entries.get(issueId);
      const dueAt = now + Math.max(0, enqueueOptions.delayMs ?? 0);
      if (!existing) entries.set(issueId, { companyId, dueAt, attempts: 0 });
      else if (enqueueOptions.retryNow) entries.set(issueId, { ...existing, dueAt: Math.min(existing.dueAt, dueAt) });
      worker.wake();
      return true;
    },
    size: () => entries.size,
  };
  activeQueue = queue;

  const unsubscribe = (options.subscribe ?? subscribeAllCompanyLiveEvents)((event: LiveEvent) => {
    if (event.type !== "activity.logged") return;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (payload.action !== "issue.created" || typeof payload.entityId !== "string") return;
    queue.enqueue(event.companyId, payload.entityId, { delayMs: SETTLE_DELAY_MS });
  });

  return {
    ready: worker.ready,
    enqueue: queue.enqueue,
    size: queue.size,
    idleWork,
    async stop() {
      stopped = true;
      if (activeQueue === queue) activeQueue = null;
      unsubscribe();
      unregisterProbe();
      await worker.stop();
    },
  };
}
