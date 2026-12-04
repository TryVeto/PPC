import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import { issues, personVerdicts, type Db } from "@paperclipai/db";
import {
  isUuidLike,
  personVerdictInputSchema,
  type PersonVerdictInput,
  type PersonVerdictReceipt,
} from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { persistActivity, publishActivity } from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import {
  createM2LangfuseVerdicts,
  validateM2LangfuseVerdictConfiguration,
  type M2VerdictRun,
  type M2VerdictTarget,
  type M2VerdictTransport,
} from "./m2-langfuse-verdict.js";

export type {
  M2VerdictRun,
  M2VerdictTarget,
  M2VerdictTransport,
  PersonVerdictDeliveryReceipt,
} from "./m2-langfuse-verdict.js";
export type { PersonVerdictReceipt } from "@paperclipai/shared";
export { personVerdicts } from "@paperclipai/db";

export type M2PersonVerdictTransport = M2VerdictTransport;

const LEASE_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const DEFAULT_BATCH = 25;
// A slow but reachable Langfuse should not make a customer wait an hour for a
// retry that is already due; the cap only bounds an old row's growth.
const WORKER_RETRY_MS = 5_000;
// While the queue is configured, an empty probe still looks once a minute so a
// row committed by another process is never stranded behind a lost wake.
const WORKER_FALLBACK_MS = 60_000;

/**
 * The persisted verdict and delivery state live in `person_verdicts`, owned by
 * the database schema: `runId` and `issueId` are immutable provenance with no
 * foreign key, and the company FK is the only cascade.
 */
type StoredVerdict = typeof personVerdicts.$inferSelect;

export type PersonVerdictRun = M2VerdictRun & { issueId: string };

export type PersonVerdictStoreInput = {
  run: PersonVerdictRun;
  decision: PersonVerdictInput;
  actorId: string;
};

function identifier(value: unknown, message: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || !/^[\x21-\x7e]+$/.test(value)) {
    throw unprocessable(message);
  }
  return value;
}

function normalizeDecision(decision: PersonVerdictInput): {
  value: PersonVerdictInput["value"];
  note: string | null;
  decidedAt: string;
} {
  const parsed = personVerdictInputSchema.safeParse(decision);
  if (!parsed.success) throw unprocessable("The verdict is invalid.");
  const decidedAt = new Date(parsed.data.decidedAt);
  if (Number.isNaN(decidedAt.getTime())) throw unprocessable("The verdict decision time is invalid.");
  // Milliseconds are the precision both the hash and the score timestamp keep,
  // so "12:00:00Z" and "12:00:00.000Z" name the same submission.
  return {
    value: parsed.data.value,
    note: parsed.data.note ?? null,
    decidedAt: decidedAt.toISOString(),
  };
}

function normalizeRun(run: PersonVerdictStoreInput["run"]): PersonVerdictStoreInput["run"] {
  if (!Number.isSafeInteger(run.runNumber) || run.runNumber < 1) {
    throw unprocessable("The run number is invalid.");
  }
  return {
    id: identifier(run.id, "The run identity is invalid."),
    companyId: identifier(run.companyId, "The run identity is invalid."),
    issueId: identifier(run.issueId, "The run identity is invalid."),
    issueKey: identifier(run.issueKey, "The run identity is invalid."),
    runNumber: run.runNumber,
    agentId: identifier(run.agentId, "The run identity is invalid."),
  };
}

/**
 * Identity of one operator submission, independent of Langfuse. The same
 * normalized decision always names the same row, so a retried request is a
 * no-op rather than a second verdict with a second score id.
 */
export function m2PersonVerdictId(
  run: PersonVerdictRun,
  decision: { value: PersonVerdictInput["value"]; note?: string | null; decidedAt: string },
  actorId: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify({
      runId: run.id,
      companyId: run.companyId,
      actorId,
      value: decision.value,
      note: decision.note ?? null,
      decidedAt: decision.decidedAt,
    }))
    .digest("hex");
}

function storeReceipt(row: StoredVerdict): PersonVerdictReceipt {
  return {
    verdictId: row.id,
    issueKey: row.issueKey,
    runNumber: row.runNumber,
    deliveryStatus: row.deliveredAt ? "delivered" : "pending",
    scoreId: row.scoreId,
    traceId: row.traceId,
  };
}

/**
 * Persist the audit entry, the verdict, and the wake that tells the delivery
 * worker the row exists, all in one transaction. No network call happens here:
 * an operator's send-back is durable before Langfuse is ever contacted.
 */
export async function recordM2PersonVerdict(
  db: Db,
  input: PersonVerdictStoreInput,
): Promise<PersonVerdictReceipt> {
  const run = normalizeRun(input.run);
  const decision = normalizeDecision(input.decision);
  const actorId = identifier(input.actorId, "The deciding actor is invalid.");
  const id = m2PersonVerdictId(run, decision, actorId);

  const outcome = await db.transaction(async tx => {
    // Register intent before the write so a crash after commit still leaves a
    // durable wake, never a verdict nobody looks at. A new verdict is also the
    // cheapest moment to refresh the issue's cached critic score; the score
    // worker wakes on the same commit and performs the only Langfuse read.
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.m2PersonVerdicts, `verdict:${id}`);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.m2IssueSync, `issue:${run.issueId}`);

    const [inserted] = await tx.insert(personVerdicts).values({
      id,
      companyId: run.companyId,
      runId: run.id,
      issueId: run.issueId,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      agentId: run.agentId,
      actorId,
      value: decision.value,
      note: decision.note,
      decidedAt: new Date(decision.decidedAt),
    }).onConflictDoNothing({ target: personVerdicts.id }).returning();

    if (!inserted) {
      const [existing] = await tx.select().from(personVerdicts).where(and(
        eq(personVerdicts.id, id),
        eq(personVerdicts.companyId, run.companyId),
      )).limit(1);
      if (!existing) throw new HttpError(409, "The verdict identity belongs to another company.");
      return { row: existing, inserted: false as const, publication: null };
    }

    // The durable row is the source of truth for the local sent-back count, so
    // that count is useful even while Langfuse is unreachable. Only a newly
    // inserted sent-back verdict increments it, and the issue row serializes
    // concurrent submissions. The lower bound is the immutable count of stored
    // sent-back verdicts, which repairs a stale counter without ever lowering
    // one. The same write clears the score throttle so the new review is read
    // promptly; it never changes the issue's status or `updatedAt`.
    if (decision.value === "sent_back") {
      await tx.update(issues).set({
        scoreSyncCheckedAt: null,
        sentBackCount: sql`greatest(${issues.sentBackCount} + 1, (
          select count(*)::int from ${personVerdicts}
          where ${personVerdicts.companyId} = ${run.companyId}
            and ${personVerdicts.issueId} = ${run.issueId}
            and ${personVerdicts.value} = 'sent_back'
        ))`,
      }).where(and(
        eq(issues.id, run.issueId),
        eq(issues.companyId, run.companyId),
      ));
    } else {
      await tx.update(issues).set({
        scoreSyncCheckedAt: null,
      }).where(and(
        eq(issues.id, run.issueId),
        eq(issues.companyId, run.companyId),
      ));
    }

    // One audit row, written atomically with the verdict, and only when the
    // verdict was actually created. The note stays in the verdict: operator
    // feedback is not copied into the activity feed.
    const { publication } = await persistActivity(tx as unknown as Db, {
      companyId: run.companyId,
      actorType: "user",
      actorId,
      action: "heartbeat.person_verdict",
      entityType: "heartbeat_run",
      entityId: run.id,
      agentId: run.agentId,
      runId: run.id,
      issueId: run.issueId,
      details: {
        agentId: run.agentId,
        issueKey: run.issueKey,
        runNumber: run.runNumber,
        value: decision.value,
        verdictId: id,
        deliveryStatus: "pending",
        scoreId: null,
        traceId: null,
      },
    });
    return { row: inserted, inserted: true as const, publication };
  });

  // Publish only once the transaction is committed, so no reader sees an audit
  // event for a verdict that rolled back.
  if (outcome.inserted && outcome.publication) publishActivity(outcome.publication);
  return storeReceipt(outcome.row);
}

export type M2PersonVerdictDeliveryOptions = {
  /** Only rows of this company are ever claimed. */
  companyId: string;
  transport: M2VerdictTransport;
  now?: () => Date;
  limit?: number;
  /** Stop starting new attempts during a drain or shutdown. */
  canStartAttempt?: () => boolean;
};

export type M2PersonVerdictDeliverySummary = {
  claimed: number;
  delivered: number;
  retrying: number;
};

type DeliveryRow = StoredVerdict;

function runFor(row: DeliveryRow): PersonVerdictRun {
  return {
    id: row.runId,
    companyId: row.companyId,
    issueId: row.issueId,
    issueKey: row.issueKey,
    runNumber: row.runNumber,
    agentId: row.agentId,
  };
}

function decisionFor(row: DeliveryRow): PersonVerdictInput {
  return {
    value: row.value as PersonVerdictInput["value"],
    ...(row.note ? { note: row.note } : {}),
    decidedAt: row.decidedAt.toISOString(),
  };
}

function pinnedTarget(row: DeliveryRow): M2VerdictTarget | null {
  if (!row.traceId || !row.scoreId) return null;
  return {
    traceId: row.traceId,
    scoreId: row.scoreId,
    ...(row.traceEnvironment ? { environment: row.traceEnvironment } : {}),
  };
}

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempts, 1) - 1, 30));
}

/**
 * Claim and deliver one batch of due verdicts for a company.
 *
 * Candidate ids are read once, but each row is claimed in its own short update
 * immediately before delivery, using the clock at that moment. A long batch
 * therefore never holds leases it has not started using, and a row that fails
 * is not retried again by the same invocation. The network calls happen outside
 * any transaction; every write back to the row is fenced by the lease token, and
 * ownership is re-checked just before the POST.
 */
export async function deliverM2PersonVerdicts(
  db: Db,
  options: M2PersonVerdictDeliveryOptions,
): Promise<M2PersonVerdictDeliverySummary> {
  const companyId = identifier(options.companyId, "The company is invalid.");
  const clock = () => options.now?.() ?? new Date();
  const batchAt = clock();
  if (Number.isNaN(batchAt.getTime())) throw unprocessable("The delivery clock is invalid.");
  const limit = options.limit ?? DEFAULT_BATCH;

  const candidates = await db.select({ id: personVerdicts.id }).from(personVerdicts).where(and(
    eq(personVerdicts.companyId, companyId),
    isNull(personVerdicts.deliveredAt),
    lte(personVerdicts.nextAttemptAt, batchAt),
    or(isNull(personVerdicts.leaseUntil), lte(personVerdicts.leaseUntil, batchAt)),
  )).orderBy(asc(personVerdicts.nextAttemptAt), asc(personVerdicts.id)).limit(limit);

  let claimed = 0;
  let delivered = 0;
  for (const candidate of candidates) {
    if (options.canStartAttempt?.() === false) break;

    const claimedAt = clock();
    if (Number.isNaN(claimedAt.getTime())) throw unprocessable("The delivery clock is invalid.");
    const leaseToken = randomUUID();
    const [row] = await db.update(personVerdicts).set({
      leaseToken,
      leaseUntil: new Date(claimedAt.getTime() + LEASE_MS),
    }).where(and(
      eq(personVerdicts.id, candidate.id),
      eq(personVerdicts.companyId, companyId),
      isNull(personVerdicts.deliveredAt),
      lte(personVerdicts.nextAttemptAt, claimedAt),
      or(isNull(personVerdicts.leaseUntil), lte(personVerdicts.leaseUntil, claimedAt)),
    )).returning();
    if (!row) continue;
    claimed += 1;

    const run = runFor(row);
    const decision = decisionFor(row);
    const held = and(
      eq(personVerdicts.id, row.id),
      eq(personVerdicts.companyId, companyId),
      eq(personVerdicts.leaseToken, leaseToken),
      isNull(personVerdicts.deliveredAt),
    );
    const unexpired = () => and(held, gt(personVerdicts.leaseUntil, clock()));

    try {
      let target = pinnedTarget(row);
      if (!target) {
        // Pin the trace and the score id to the row before the first POST, so a
        // later attempt reuses them even if the trace lookup would decide
        // differently.
        const resolved = await options.transport.resolveTarget(run, decision, row.actorId);
        target = resolved;
        const [written] = await db.update(personVerdicts).set({
          traceId: resolved.traceId,
          scoreId: resolved.scoreId,
          traceEnvironment: resolved.environment ?? null,
        }).where(unexpired()).returning({ id: personVerdicts.id });
        if (!written) continue;
      }

      // Re-check ownership immediately before the network write, including for
      // an already-pinned target; a lease that expired mid-batch must not post.
      const [owned] = await db.select({ id: personVerdicts.id }).from(personVerdicts)
        .where(unexpired()).limit(1);
      if (!owned) continue;

      await options.transport.postScore(run, decision, row.actorId, target);

      // Acceptance is stamped with the clock at acceptance, not at claim: a slow
      // POST must not look like it succeeded in the past.
      const acceptedAt = clock();
      const [done] = await db.update(personVerdicts).set({
        attempts: row.attempts + 1,
        deliveredAt: acceptedAt,
        nextAttemptAt: acceptedAt,
        leaseToken: null,
        leaseUntil: null,
      }).where(held).returning({ id: personVerdicts.id });
      if (done) delivered += 1;
    } catch (error) {
      // Backoff starts when the attempt failed, so a slow failure is never
      // immediately due again.
      const failedAt = clock();
      const attempts = row.attempts + 1;
      // The retry only ever reuses the pinned target above, so an accepted
      // write whose acknowledgement was lost posts the same score id again.
      await db.update(personVerdicts).set({
        attempts,
        nextAttemptAt: new Date(failedAt.getTime() + backoffMs(attempts)),
        leaseToken: null,
        leaseUntil: null,
      }).where(held);
      logger.warn(
        { verdictId: row.id, attempts, error: error instanceof Error ? error.name : "unknown" },
        "M2 person verdict delivery failed; retry scheduled",
      );
    }
  }

  return { claimed, delivered, retrying: claimed - delivered };
}

/** True when this company has a verdict that is due and not leased elsewhere. */
export async function hasPendingM2PersonVerdicts(
  db: Db,
  companyId: string,
  at: Date,
): Promise<boolean> {
  const [row] = await db.select({ id: personVerdicts.id }).from(personVerdicts).where(and(
    eq(personVerdicts.companyId, companyId),
    isNull(personVerdicts.deliveredAt),
    lte(personVerdicts.nextAttemptAt, at),
    or(isNull(personVerdicts.leaseUntil), lte(personVerdicts.leaseUntil, at)),
  )).limit(1);
  return Boolean(row);
}

/**
 * The next moment this company's undelivered work could run: the retry time,
 * or the end of a lease another worker holds. Null when nothing is pending.
 */
export async function nextM2PersonVerdictAt(db: Db, companyId: string): Promise<number | null> {
  const [row] = await db.select({
    at: sql<Date | null>`min(greatest(${personVerdicts.nextAttemptAt}, coalesce(${personVerdicts.leaseUntil}, ${personVerdicts.nextAttemptAt})))`,
  }).from(personVerdicts).where(and(
    eq(personVerdicts.companyId, companyId),
    isNull(personVerdicts.deliveredAt),
  ));
  const at = row?.at;
  return at ? new Date(at).getTime() : null;
}

export type M2PersonVerdictWorkerOptions = {
  companyId: string;
  transport: M2VerdictTransport;
  /** False during idle drain, warm standby, or shutdown. */
  canRun: () => boolean;
  now?: () => Date;
};

type Coordinator = Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">;

/**
 * A scoped worker, not a global sweep: it only ever claims the configured
 * company's rows. Registering it does not depend on Langfuse being reachable.
 */
export function registerM2PersonVerdictDeliveryWork(
  db: Db,
  coordinator: Coordinator,
  options: M2PersonVerdictWorkerOptions,
) {
  const now = options.now ?? (() => new Date());
  let nextAt: number | null = null;

  return coordinator.register(DELIVERY_QUEUES.m2PersonVerdicts, {
    retryMs: WORKER_RETRY_MS,
    pausePassiveMaintenance: true,
    async run(signal) {
      if (signal.aborted || !options.canRun()) return;
      await deliverM2PersonVerdicts(db, {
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
      const pending = await hasPendingM2PersonVerdicts(db, options.companyId, probe);
      const deadline = await nextM2PersonVerdictAt(db, options.companyId);
      // An empty queue still probes on a scoped fallback, so a row another
      // process committed without a notification is not stranded forever.
      nextAt = deadline ?? probe.getTime() + WORKER_FALLBACK_MS;
      return pending;
    },
    nextRunAt: () => nextAt,
  });
}

export type M2PersonVerdictConfiguredWorker = {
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
export function registerConfiguredM2PersonVerdictDeliveryWork(
  db: Db,
  coordinator: Coordinator,
  options: { canRun: () => boolean; env?: NodeJS.ProcessEnv },
): M2PersonVerdictConfiguredWorker | null {
  const env = options.env ?? process.env;
  const companyId = env.PAPERCLIP_M2_LANGFUSE_COMPANY_ID?.trim();
  if (!companyId) return null;
  if (!isUuidLike(companyId)) {
    logger.warn("M2 person verdict delivery requires a company UUID; verdicts will queue");
    return null;
  }

  try {
    // Validates the deployment settings synchronously; it never contacts
    // Langfuse. Invalid settings must stand the worker down before it queries
    // the queue, not fail later inside each delivery.
    validateM2LangfuseVerdictConfiguration(env);
  } catch {
    logger.warn({ companyId }, "M2 person verdict delivery is not configured; verdicts will queue");
    return null;
  }
  const transport = createM2LangfuseVerdicts(env);

  return registerM2PersonVerdictDeliveryWork(db, coordinator, {
    companyId,
    transport,
    canRun: options.canRun,
  });
}
