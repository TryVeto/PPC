import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { issues, recipeCases, type Db } from "@paperclipai/db";
import {
  recipeCaseInputSchema,
  type RecipeCaseReceipt,
} from "@paperclipai/shared";
import { conflict, HttpError, unprocessable } from "../errors.js";
import { isConversation } from "../lib/conversation-wake-policy.js";
import { logger } from "../middleware/logger.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { canActorReadIssuePrivacy } from "./authorization.js";
import { dashboardConversationReadable } from "./responsibility-privacy.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import {
  createM2LangfuseCases,
  validateM2LangfuseCaseConfiguration,
  type M2CaseTransport,
} from "./m2-langfuse-case.js";

export type { RecipeCaseInput, RecipeCaseReceipt } from "@paperclipai/shared";
export { recipeCases } from "@paperclipai/db";

export type M2RecipeCaseTransport = M2CaseTransport;

export type M2RecipeCaseRun = {
  id: string;
  companyId: string;
  issueId: string;
  issueKey: string;
  runNumber: number;
  agentId: string;
  recipeId: string;
  recipeVersion: number;
};

/** The sanitized task snapshot the reviewer saw, not the raw prompt or transcript. */
export type M2RecipeCaseSnapshot = {
  title: string;
  description: string | null;
};

export type M2RecipeCaseStoreInput = {
  run: M2RecipeCaseRun;
  actorId: string;
  input: M2RecipeCaseSnapshot;
  note?: string;
};

const LEASE_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const DEFAULT_BATCH = 25;
// A slow but reachable Langfuse should not make a captured case wait an hour
// for a retry that is already due; the cap only bounds an old row's growth.
const WORKER_RETRY_MS = 5_000;
// While the queue is configured, an empty probe still looks once a minute so a
// row committed by another process is never stranded behind a lost wake.
const WORKER_FALLBACK_MS = 60_000;

// The snapshot is the reviewer-visible task, so it is bounded rather than
// silently cut: a longer task is a capture the operator should see fail.
const SNAPSHOT_TITLE_MAX = 1_000;
const SNAPSHOT_DESCRIPTION_MAX = 32_000;
const CASE_ID_PREFIX = "m2-recipe-case";

/**
 * The persisted case and delivery state live in `recipe_cases`, owned by the
 * database schema: `runId`, `issueId`, `agentId` and the recipe pin are
 * immutable provenance with no foreign key, and the company FK is the only
 * cascade.
 */
type StoredCase = typeof recipeCases.$inferSelect;

function identifier(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || !/^[\x21-\x7e]+$/.test(value)) {
    throw unprocessable(message);
  }
  return value;
}

function uuid(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length !== 36 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw unprocessable(message);
  }
  return value;
}

function normalizeRun(run: M2RecipeCaseStoreInput["run"]): M2RecipeCaseRun {
  if (!Number.isSafeInteger(run.runNumber) || run.runNumber < 1) {
    throw unprocessable("The run number is invalid.");
  }
  if (!Number.isSafeInteger(run.recipeVersion) || run.recipeVersion < 1) {
    throw unprocessable("The recipe pin is invalid.");
  }
  return {
    id: uuid(run.id, "The run identity is invalid."),
    companyId: uuid(run.companyId, "The run identity is invalid."),
    issueId: uuid(run.issueId, "The run identity is invalid."),
    issueKey: identifier(run.issueKey, "The run identity is invalid."),
    runNumber: run.runNumber,
    agentId: uuid(run.agentId, "The run identity is invalid."),
    recipeId: identifier(run.recipeId, "The recipe pin is invalid."),
    recipeVersion: run.recipeVersion,
  };
}

/**
 * Bound the reviewer-visible snapshot without rewriting it: only the normal
 * trim is applied, and anything that would change what was reviewed rejects.
 */
function normalizeSnapshot(input: M2RecipeCaseStoreInput["input"]): M2RecipeCaseSnapshot {
  const title = typeof input?.title === "string" ? input.title.trim() : "";
  if (!title || title.length > SNAPSHOT_TITLE_MAX) {
    throw unprocessable("The task snapshot title is invalid.");
  }
  if (input.description !== null && typeof input.description !== "string") {
    throw unprocessable("The task snapshot description is invalid.");
  }
  const description = input.description === null ? null : input.description.trim();
  if (description !== null && description.length > SNAPSHOT_DESCRIPTION_MAX) {
    throw unprocessable("The task snapshot description is invalid.");
  }
  return { title, description: description === "" ? null : description };
}

function normalizeNote(note: M2RecipeCaseStoreInput["note"]): string | null {
  const parsed = recipeCaseInputSchema.safeParse(note === undefined ? {} : { note });
  if (!parsed.success) throw unprocessable("The case note is invalid.");
  return parsed.data.note ?? null;
}

export function m2RecipeCaseDatasetName(recipeId: string): string {
  return `paperclip-cases/${recipeId}`;
}

export function m2RecipeCaseLabel(run: { issueKey: string; runNumber: number }): string {
  return `${run.issueKey} · Run ${run.runNumber}`;
}

/**
 * Identity of one captured case, independent of Langfuse. It covers the run and
 * company only, so a repeated capture — with or without the same note — names
 * the same row. The prefix keeps the digest distinct from verdict identities
 * that hash a similar tuple.
 */
export function m2RecipeCaseId(run: Pick<M2RecipeCaseRun, "id" | "companyId">): string {
  return createHash("sha256")
    .update(JSON.stringify({
      prefix: CASE_ID_PREFIX,
      runId: run.id,
      companyId: run.companyId,
    }))
    .digest("hex");
}

function storeReceipt(row: StoredCase): RecipeCaseReceipt {
  return {
    id: row.id,
    runId: row.runId,
    recipeId: row.recipeId,
    recipeVersion: row.recipeVersion,
    label: m2RecipeCaseLabel(row),
    ...(row.note ? { note: row.note } : {}),
    deliveryStatus: row.deliveredAt ? "delivered" : "pending",
  };
}

/**
 * The first capture is immutable, but a later note is not silently discarded:
 * a retry that repeats the stored note (or omits one) returns the stored case,
 * and any other nonempty note is refused rather than overwritten.
 */
function receiptForExisting(row: StoredCase, note: string | null): RecipeCaseReceipt {
  if (note !== null && note !== row.note) {
    throw conflict("A case was already captured for this run with a different note.");
  }
  return storeReceipt(row);
}

/**
 * Persist the audit entry, the case, and the wake that tells the delivery
 * worker the row exists, all in one transaction. No network call happens here:
 * an operator's capture is durable before Langfuse is ever contacted.
 */
export async function recordM2RecipeCase(
  db: Db,
  input: M2RecipeCaseStoreInput,
): Promise<RecipeCaseReceipt> {
  const run = normalizeRun(input.run);
  const snapshot = normalizeSnapshot(input.input);
  const actorId = identifier(input.actorId, "The capturing actor is invalid.");
  const note = normalizeNote(input.note);
  const id = m2RecipeCaseId(run);
  const datasetName = m2RecipeCaseDatasetName(run.recipeId);

  const outcome = await db.transaction(async tx => {
    // A repeated capture is the common path; read it before registering intent
    // so an unchanged retry neither audits nor wakes delivery again.
    const [existing] = await tx.select().from(recipeCases).where(and(
      eq(recipeCases.companyId, run.companyId),
      eq(recipeCases.runId, run.id),
    )).limit(1);
    if (existing) return { row: existing, inserted: false as const, publication: null };

    // Register intent before the write so a crash after commit still leaves a
    // durable wake, never a case nobody looks at.
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.m2RecipeCases, `case:${id}`);

    // A concurrent capture collides with both the stable id and company/run
    // uniqueness. Suppress either conflict, then re-read only the scoped row.
    const [inserted] = await tx.insert(recipeCases).values({
      id,
      companyId: run.companyId,
      runId: run.id,
      issueId: run.issueId,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      agentId: run.agentId,
      actorId,
      recipeId: run.recipeId,
      recipeVersion: run.recipeVersion,
      datasetName,
      input: snapshot,
      outputRef: `/api/heartbeat-runs/${run.id}`,
      note,
    }).onConflictDoNothing().returning();

    if (!inserted) {
      // Another process captured the same run first; its immutable row wins.
      const [raced] = await tx.select().from(recipeCases).where(and(
        eq(recipeCases.companyId, run.companyId),
        eq(recipeCases.runId, run.id),
      )).limit(1);
      if (!raced) throw new HttpError(409, "The case identity belongs to another company.");
      return { row: raced, inserted: false as const, publication: null };
    }

    // One audit row, written atomically with the case, and only when the case
    // was actually created. Neither the note nor the task text is copied into
    // the activity feed.
    const { publication } = await persistActivity(tx as unknown as Db, {
      companyId: run.companyId,
      actorType: "user",
      actorId,
      action: "heartbeat.recipe_case",
      entityType: "heartbeat_run",
      entityId: run.id,
      agentId: run.agentId,
      runId: run.id,
      issueId: run.issueId,
      details: {
        agentId: run.agentId,
        issueKey: run.issueKey,
        runNumber: run.runNumber,
        recipeId: run.recipeId,
        recipeVersion: run.recipeVersion,
        datasetName,
        caseId: id,
        deliveryStatus: "pending",
      },
    });
    return { row: inserted, inserted: true as const, publication };
  });

  // Publish only once the transaction is committed, so no reader sees an audit
  // event for a case that rolled back.
  if (outcome.inserted && outcome.publication) publishActivity(outcome.publication);
  return outcome.inserted ? storeReceipt(outcome.row) : receiptForExisting(outcome.row, note);
}

/**
 * Canonical check that one task may be exported as a case, independent of the
 * acting board user: the task must belong to this company, must be public
 * through every privacy ancestor (including a private project), and must not be
 * a personal conversation. Lifecycle does not decide: finished public
 * work stays exportable, including after acceptance closes the task.
 */
export async function canExportM2RecipeCaseIssue(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<boolean> {
  if (typeof companyId !== "string" || typeof issueId !== "string") return false;
  const [issue] = await db.select({
    id: issues.id,
    companyId: issues.companyId,
    visibility: issues.visibility,
    privacyRootIssueId: issues.privacyRootIssueId,
    responsibleUserId: issues.responsibleUserId,
    createdByUserId: issues.createdByUserId,
    assigneeUserId: issues.assigneeUserId,
    assigneeAgentId: issues.assigneeAgentId,
    projectId: issues.projectId,
    originKind: issues.originKind,
    originId: issues.originId,
    conversationAgentId: issues.conversationAgentId,
    conversationUserId: issues.conversationUserId,
  }).from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).limit(1);
  if (!issue) return false;
  if (isConversation(issue) || !dashboardConversationReadable({ type: "none" }, issue)) return false;
  // Privacy ancestry and a private project are enforced by the canonical
  // predicate, whether or not the privacy toggle is on.
  return canActorReadIssuePrivacy(db, { type: "none" }, issue);
}

export type M2RecipeCaseDeliveryOptions = {
  /** Only rows of this company are ever claimed. */
  companyId: string;
  transport: M2RecipeCaseTransport;
  now?: () => Date;
  limit?: number;
  /** Stop starting new attempts during a drain or shutdown. */
  canStartAttempt?: () => boolean;
};

export type M2RecipeCaseDeliverySummary = {
  claimed: number;
  delivered: number;
  retrying: number;
};

type DeliveryRow = StoredCase;

function deliveryItem(row: DeliveryRow) {
  return {
    id: row.id,
    companyId: row.companyId,
    datasetName: row.datasetName,
    runId: row.runId,
    issueKey: row.issueKey,
    runNumber: row.runNumber,
    recipeId: row.recipeId,
    recipeVersion: row.recipeVersion,
    input: row.input,
    outputRef: row.outputRef,
    note: row.note,
  };
}

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 30));
}

/**
 * Claim and deliver one batch of due cases for a company.
 *
 * Candidate ids are read once, but each row is claimed in its own short update
 * immediately before delivery, using the clock at that moment. A long batch
 * therefore never holds leases it has not started using, and a row that fails
 * is not retried again by the same invocation. The network calls happen outside
 * any transaction; every write back to the row is fenced by the lease token,
 * and export eligibility is re-checked just before the POST.
 */
export async function deliverM2RecipeCases(
  db: Db,
  options: M2RecipeCaseDeliveryOptions,
): Promise<M2RecipeCaseDeliverySummary> {
  const companyId = uuid(options.companyId, "The company is invalid.");
  const clock = () => options.now?.() ?? new Date();
  const batchAt = clock();
  if (Number.isNaN(batchAt.getTime())) throw unprocessable("The delivery clock is invalid.");
  const limit = options.limit ?? DEFAULT_BATCH;

  const candidates = await db.select({ id: recipeCases.id }).from(recipeCases).where(and(
    eq(recipeCases.companyId, companyId),
    isNull(recipeCases.deliveredAt),
    lte(recipeCases.nextAttemptAt, batchAt),
    or(isNull(recipeCases.leaseUntil), lte(recipeCases.leaseUntil, batchAt)),
  )).orderBy(asc(recipeCases.nextAttemptAt), asc(recipeCases.id)).limit(limit);

  let claimed = 0;
  let delivered = 0;
  for (const candidate of candidates) {
    if (options.canStartAttempt?.() === false) break;

    const claimedAt = clock();
    if (Number.isNaN(claimedAt.getTime())) throw unprocessable("The delivery clock is invalid.");
    const leaseToken = randomUUID();
    const [row] = await db.update(recipeCases).set({
      leaseToken,
      leaseUntil: new Date(claimedAt.getTime() + LEASE_MS),
    }).where(and(
      eq(recipeCases.id, candidate.id),
      eq(recipeCases.companyId, companyId),
      isNull(recipeCases.deliveredAt),
      lte(recipeCases.nextAttemptAt, claimedAt),
      or(isNull(recipeCases.leaseUntil), lte(recipeCases.leaseUntil, claimedAt)),
    )).returning();
    if (!row) continue;
    claimed += 1;

    const held = and(
      eq(recipeCases.id, row.id),
      eq(recipeCases.companyId, companyId),
      eq(recipeCases.leaseToken, leaseToken),
      isNull(recipeCases.deliveredAt),
    );
    const unexpired = () => and(held, gt(recipeCases.leaseUntil, clock()));

    try {
      // Access can become private after capture. The row stays pending and
      // backs off rather than exporting a task the company no longer shares.
      if (!(await canExportM2RecipeCaseIssue(db, companyId, row.issueId))) {
        const blockedAt = clock();
        const attempts = row.attempts + 1;
        await db.update(recipeCases).set({
          attempts,
          nextAttemptAt: new Date(blockedAt.getTime() + backoffMs(attempts)),
          leaseToken: null,
          leaseUntil: null,
        }).where(held);
        logger.warn(
          { caseId: row.id, attempts },
          "M2 recipe case is no longer exportable; retry scheduled",
        );
        continue;
      }

      // Re-check ownership immediately before the network write; a lease that
      // expired mid-batch must not post.
      const [owned] = await db.select({ id: recipeCases.id }).from(recipeCases)
        .where(unexpired()).limit(1);
      if (!owned) continue;

      await options.transport.deliverCase(deliveryItem(row));

      // Acceptance is stamped with the clock at acceptance, not at claim: a slow
      // POST must not look like it succeeded in the past.
      const acceptedAt = clock();
      const [done] = await db.update(recipeCases).set({
        attempts: row.attempts + 1,
        deliveredAt: acceptedAt,
        nextAttemptAt: acceptedAt,
        leaseToken: null,
        leaseUntil: null,
      }).where(held).returning({ id: recipeCases.id });
      if (done) delivered += 1;
    } catch (error) {
      // Backoff starts when the attempt failed, so a slow failure is never
      // immediately due again.
      const failedAt = clock();
      const attempts = row.attempts + 1;
      await db.update(recipeCases).set({
        attempts,
        nextAttemptAt: new Date(failedAt.getTime() + backoffMs(attempts)),
        leaseToken: null,
        leaseUntil: null,
      }).where(held);
      logger.warn(
        { caseId: row.id, attempts, error: error instanceof Error ? error.name : "unknown" },
        "M2 recipe case delivery failed; retry scheduled",
      );
    }
  }

  return { claimed, delivered, retrying: claimed - delivered };
}

/** True when this company has a case that is due and not leased elsewhere. */
export async function hasPendingM2RecipeCases(
  db: Db,
  companyId: string,
  at: Date,
): Promise<boolean> {
  const [row] = await db.select({ id: recipeCases.id }).from(recipeCases).where(and(
    eq(recipeCases.companyId, companyId),
    isNull(recipeCases.deliveredAt),
    lte(recipeCases.nextAttemptAt, at),
    or(isNull(recipeCases.leaseUntil), lte(recipeCases.leaseUntil, at)),
  )).limit(1);
  return Boolean(row);
}

/**
 * The next moment this company's undelivered work could run: the retry time,
 * or the end of a lease another worker holds. Null when nothing is pending.
 */
export async function nextM2RecipeCaseAt(db: Db, companyId: string): Promise<number | null> {
  const [row] = await db.select({
    at: sql<Date | null>`min(greatest(${recipeCases.nextAttemptAt}, coalesce(${recipeCases.leaseUntil}, ${recipeCases.nextAttemptAt})))`,
  }).from(recipeCases).where(and(
    eq(recipeCases.companyId, companyId),
    isNull(recipeCases.deliveredAt),
  ));
  const at = row?.at;
  return at ? new Date(at).getTime() : null;
}

export type M2RecipeCaseWorkerOptions = {
  companyId: string;
  transport: M2RecipeCaseTransport;
  /** False during idle drain, warm standby, or shutdown. */
  canRun: () => boolean;
  now?: () => Date;
};

type Coordinator = Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">;

/**
 * A scoped worker, not a global sweep: it only ever claims the configured
 * company's rows. Registering it does not depend on Langfuse being reachable.
 */
export function registerM2RecipeCaseDeliveryWork(
  db: Db,
  coordinator: Coordinator,
  options: M2RecipeCaseWorkerOptions,
) {
  const now = options.now ?? (() => new Date());
  let nextAt: number | null = null;

  return coordinator.register(DELIVERY_QUEUES.m2RecipeCases, {
    retryMs: WORKER_RETRY_MS,
    pausePassiveMaintenance: true,
    async run(signal) {
      if (signal.aborted || !options.canRun()) return;
      await deliverM2RecipeCases(db, {
        companyId: options.companyId,
        transport: options.transport,
        now,
        canStartAttempt: () => !signal.aborted && options.canRun(),
      });
    },
    async hasPending() {
      if (!options.canRun()) {
        // Leave a memory-only wake; do not query during drain or standby.
        nextAt = now().getTime() + WORKER_RETRY_MS;
        return false;
      }
      const probe = now();
      const pending = await hasPendingM2RecipeCases(db, options.companyId, probe);
      const deadline = await nextM2RecipeCaseAt(db, options.companyId);
      // An empty queue still probes on a scoped fallback, so a row another
      // process committed without a notification is not stranded forever.
      nextAt = deadline ?? probe.getTime() + WORKER_FALLBACK_MS;
      return pending;
    },
    nextRunAt: () => nextAt,
  });
}

export type M2RecipeCaseConfiguredWorker = {
  stop: () => Promise<void>;
  ready: Promise<unknown>;
  wake: () => void;
};

/**
 * Register the worker from environment configuration. Returns null when this
 * deployment has no M2 Langfuse company or when the transport cannot be built;
 * an unreachable Langfuse is not a reason to stand down, only a failed POST is
 * (which the durable row retries).
 */
export function registerConfiguredM2RecipeCaseDeliveryWork(
  db: Db,
  coordinator: Coordinator,
  options: { canRun: () => boolean; env?: NodeJS.ProcessEnv },
): M2RecipeCaseConfiguredWorker | null {
  const env = options.env ?? process.env;
  const companyId = env.PAPERCLIP_M2_LANGFUSE_COMPANY_ID?.trim();
  if (!companyId) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(companyId)) {
    logger.warn("M2 recipe case delivery requires a company UUID; cases will queue");
    return null;
  }

  try {
    // Validates the deployment settings synchronously; it never contacts
    // Langfuse. Invalid settings must stand the worker down before it queries
    // the queue, not fail later inside each delivery.
    validateM2LangfuseCaseConfiguration(env);
  } catch {
    logger.warn({ companyId }, "M2 recipe case delivery is not configured; cases will queue");
    return null;
  }
  const transport = createM2LangfuseCases(env);

  return registerM2RecipeCaseDeliveryWork(db, coordinator, {
    companyId,
    transport,
    canRun: options.canRun,
  });
}
