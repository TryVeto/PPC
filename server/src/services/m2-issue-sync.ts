import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { heartbeatRuns, issues, personVerdicts, projects, type Db } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import type { M2VerdictRun } from "./m2-langfuse-verdict.js";
import {
  createM2IssueScoreReader,
  validateM2IssueScoreConfiguration,
  type M2IssueScoreReader,
} from "./m2-langfuse-issue-score.js";

/**
 * Paperclip keeps the critic's last known score on the issue so every HTTP
 * read is local. This module owns only the database half: a bounded background
 * worker chooses issues, claims them, and publishes with a compare-and-set. The
 * read-only Langfuse client lives in `m2-langfuse-issue-score.ts`; nothing here
 * runs on a request path.
 */

const SCORE_REFRESH_MS = 5 * 60_000;
const SCORE_FAILURE_RETRY_MS = 60_000;
const DEFAULT_BATCH = 25;
const WORKER_RETRY_MS = 5_000;
const WORKER_FALLBACK_MS = 60_000;
// A failed provider is not a per-row problem. After the first failure the rest
// of the batch is skipped and every remote read waits for the cool-down, so a
// queue of old runs cannot turn an outage into a sustained request stream.
const PROVIDER_COOL_DOWN_MS = 60_000;

/**
 * A run is scoreable once it is no longer moving. These are the canonical
 * terminal run statuses; copied here so the score worker does not import the
 * large issue service it is projected into.
 */
const TERMINAL_RUN_STATUSES = ["succeeded", "interrupted", "failed", "cancelled", "timed_out"] as const;

export type M2IssueScoreSyncOptions = {
  /** Only issues of this company are ever claimed. */
  companyId: string;
  /** Null means local count repair only; no score is read or written. */
  reader: M2IssueScoreReader | null;
  now?: () => Date;
  limit?: number;
  /** Stop starting new work during a drain or shutdown. */
  canStartAttempt?: () => boolean;
  /** Stop the batch at the first provider failure. The worker then cools down. */
  stopOnProviderFailure?: boolean;
};

export type M2IssueScoreSyncSummary = {
  candidates: number;
  refreshed: number;
  unchanged: number;
  unscored: number;
  failed: number;
  raced: number;
  sentBackRepaired: number;
};

function companyIdentifier(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || !/^[\x21-\x7e]+$/.test(value)) {
    throw unprocessable("The score sync company is invalid.");
  }
  return value;
}

function terminalStatusesSql() {
  return sql.join(TERMINAL_RUN_STATUSES.map(status => sql`${status}`), sql`, `);
}

/**
 * The scoped `(companyId, issueId, runNumber)` index answers this probe. A
 * non-null issue key is required because a Langfuse read sends it as the
 * session id; an unkeyed issue is not scoreable.
 */
function eligibleRunExistsSql(companyId: string) {
  return sql`exists (select 1 from ${heartbeatRuns} run
    where run.company_id = ${companyId} and run.issue_id = ${issues.id}
      and run.run_number is not null and run.issue_key is not null
      and run.status in (${terminalStatusesSql()}))`;
}

/**
 * A score read sends the issue key to Langfuse, so only a task that is public
 * on every axis may leave the building. Board scope alone is not visibility:
 * an open issue inside a private project, or a private issue on the board, is
 * still private. This mirrors the canonical issue-visibility predicate and is
 * shared by candidate selection, the claim, the publish CAS, and the probe.
 *
 * A recorded privacy edge blocks the read even when the referenced root or
 * parent is itself open: exporting is not ancestry-aware, so an open task that
 * carries `privacyRootIssueId` or `privacyParentIssueId` stays ineligible until
 * that export path is separately qualified and tested. The guard is
 * deliberately conservative; do not relax it to reachability here, because a
 * reachability test would admit exactly the tasks whose ancestry this worker
 * cannot prove safe.
 */
function remoteEligibleIssueSql() {
  return sql`(${issues.scope} = 'board'
    and ${issues.visibility} = 'open'
    and ${issues.privacyRootIssueId} is null
    and ${issues.privacyParentIssueId} is null
    and (${issues.projectId} is null or exists (
      select 1 from ${projects} project
      where project.id = ${issues.projectId}
        and project.company_id = ${issues.companyId}
        and project.visibility = 'open'
    )))`;
}

/**
 * Recompute durable sent-back counts in bounded local work. It never calls the
 * provider, so it still catches up during a Langfuse outage or when the
 * deployment's provider settings are invalid. The update is monotonic and only
 * touches rows below the true count, so an unchanged issue is never rewritten.
 */
export async function repairM2SentBackCounts(
  db: Db,
  options: { companyId: string; limit?: number },
): Promise<number> {
  const companyId = companyIdentifier(options.companyId);
  const limit = options.limit ?? DEFAULT_BATCH;
  const rows = await db.select({
    issueId: personVerdicts.issueId,
    count: sql<number>`count(*)::int`,
  }).from(personVerdicts)
    .innerJoin(issues, and(
      eq(issues.id, personVerdicts.issueId),
      eq(issues.companyId, personVerdicts.companyId),
    ))
    .where(and(
      eq(personVerdicts.companyId, companyId),
      eq(personVerdicts.value, "sent_back"),
    ))
    .groupBy(personVerdicts.issueId, issues.sentBackCount)
    .having(sql`count(*) > ${issues.sentBackCount}`)
    .orderBy(asc(personVerdicts.issueId))
    .limit(limit);

  let repaired = 0;
  for (const row of rows) {
    const [updated] = await db.update(issues).set({
      sentBackCount: sql`greatest(${issues.sentBackCount}, ${row.count})`,
    }).where(and(
      eq(issues.id, row.issueId),
      eq(issues.companyId, companyId),
      sql`${issues.sentBackCount} < ${row.count}`,
    )).returning({ id: issues.id });
    if (updated) repaired += 1;
  }
  return repaired;
}

async function hasStaleSentBackCounts(db: Db, companyId: string): Promise<boolean> {
  const [row] = await db.select({ issueId: personVerdicts.issueId }).from(personVerdicts)
    .innerJoin(issues, and(
      eq(issues.id, personVerdicts.issueId),
      eq(issues.companyId, personVerdicts.companyId),
    ))
    .where(and(
      eq(personVerdicts.companyId, companyId),
      eq(personVerdicts.value, "sent_back"),
    ))
    .groupBy(personVerdicts.issueId, issues.sentBackCount)
    .having(sql`count(*) > ${issues.sentBackCount}`)
    .limit(1);
  return Boolean(row);
}

async function latestEligibleRun(db: Db, companyId: string, issueId: string): Promise<M2VerdictRun | null> {
  // Re-check remote eligibility after the claim so a privacy transition that
  // committed in between skips the provider call entirely. A transition during
  // the already-admitted read is fenced by the publish CAS.
  const [row] = await db.select({
    id: heartbeatRuns.id,
    issueKey: heartbeatRuns.issueKey,
    runNumber: heartbeatRuns.runNumber,
    agentId: heartbeatRuns.agentId,
  }).from(heartbeatRuns)
    .innerJoin(issues, and(
      eq(issues.id, heartbeatRuns.issueId),
      eq(issues.companyId, heartbeatRuns.companyId),
    ))
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.issueId, issueId),
      isNotNull(heartbeatRuns.runNumber),
      isNotNull(heartbeatRuns.issueKey),
      inArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]),
      remoteEligibleIssueSql(),
    )).orderBy(desc(heartbeatRuns.runNumber), desc(heartbeatRuns.id)).limit(1);
  if (!row?.issueKey || row.runNumber === null) return null;
  return {
    id: row.id,
    companyId,
    issueId,
    issueKey: row.issueKey,
    runNumber: row.runNumber,
    agentId: row.agentId,
  };
}

function latestEligibleRunSql(companyId: string, issueId: string) {
  return sql`(select run.id from ${heartbeatRuns} run
    where run.company_id = ${companyId} and run.issue_id = ${issueId}
      and run.run_number is not null and run.issue_key is not null
      and run.status in (${terminalStatusesSql()})
    order by run.run_number desc, run.id desc limit 1)`;
}

/**
 * One bounded sweep for the configured company. Local sent-back repair runs
 * first, so an outage can delay a score but never the durable counts. Each
 * issue is claimed by advancing its durable throttle mark, and a score is
 * published only while the same latest finished run and claim time still hold.
 * Re-reading an unchanged score does not rewrite its value or `scoreSyncedAt`.
 */
export async function syncM2IssueScores(
  db: Db,
  options: M2IssueScoreSyncOptions,
): Promise<M2IssueScoreSyncSummary> {
  const companyId = companyIdentifier(options.companyId);
  const clock = () => options.now?.() ?? new Date();
  const batchAt = clock();
  if (Number.isNaN(batchAt.getTime())) throw unprocessable("The score sync clock is invalid.");
  const limit = options.limit ?? DEFAULT_BATCH;
  const cutoff = new Date(batchAt.getTime() - SCORE_REFRESH_MS);

  const sentBackRepaired = await repairM2SentBackCounts(db, { companyId, limit });
  const empty = { candidates: 0, refreshed: 0, unchanged: 0, unscored: 0, failed: 0, raced: 0, sentBackRepaired };
  if (!options.reader) return empty;
  const reader = options.reader;

  const candidates = await db.select({
    id: issues.id,
    score: issues.score,
    scoreAsOf: issues.scoreAsOf,
  }).from(issues).where(and(
    eq(issues.companyId, companyId),
    // A score read sends the issue key as a Langfuse session id. Only a task
    // that is public on every axis may leave the building.
    remoteEligibleIssueSql(),
    or(isNull(issues.scoreSyncCheckedAt), lte(issues.scoreSyncCheckedAt, cutoff)),
    eligibleRunExistsSql(companyId),
  )).orderBy(sql`${issues.scoreSyncCheckedAt} asc nulls first`, asc(issues.id)).limit(limit);

  let refreshed = 0;
  let unchanged = 0;
  let unscored = 0;
  let failed = 0;
  let raced = 0;

  for (const candidate of candidates) {
    if (options.canStartAttempt?.() === false) break;

    const claimAt = clock();
    if (Number.isNaN(claimAt.getTime())) throw unprocessable("The score sync clock is invalid.");
    const [claimed] = await db.update(issues).set({
      scoreSyncCheckedAt: claimAt,
    }).where(and(
      eq(issues.id, candidate.id),
      eq(issues.companyId, companyId),
      remoteEligibleIssueSql(),
      or(isNull(issues.scoreSyncCheckedAt), lte(issues.scoreSyncCheckedAt, cutoff)),
      eligibleRunExistsSql(companyId),
    )).returning({ score: issues.score, scoreAsOf: issues.scoreAsOf });
    if (!claimed) {
      raced += 1;
      continue;
    }

    const run = await latestEligibleRun(db, companyId, candidate.id);
    if (!run) {
      // The run disappeared after the probe. Nothing was read, so the claim
      // only left its throttle behind; the next eligible run makes it due.
      unscored += 1;
      continue;
    }

    // Only the provider call may count as a failed refresh and move the
    // worker's remote cool-down. A database error from the publish below is a
    // local fault: it propagates to the delivery coordinator, which retries
    // this queue on its own interval instead of treating every other remote
    // read as unsafe.
    let measured: Awaited<ReturnType<M2IssueScoreReader["readScore"]>>;
    try {
      measured = await reader.readScore(run);
    } catch (error) {
      failed += 1;
      // The cached score and both of its timestamps stay. The throttle is due
      // after `cutoff = now - SCORE_REFRESH_MS`, so a stored `claimAt` becomes
      // eligible again only after a full refresh window. Offset it by the
      // failure retry instead, making the next attempt due 60 seconds after the
      // failure rather than six minutes later.
      const retryAt = new Date(
        claimAt.getTime() - SCORE_REFRESH_MS + SCORE_FAILURE_RETRY_MS,
      );
      await db.update(issues).set({
        scoreSyncCheckedAt: retryAt,
      }).where(and(
        eq(issues.id, candidate.id),
        eq(issues.companyId, companyId),
        remoteEligibleIssueSql(),
        eq(issues.scoreSyncCheckedAt, claimAt),
      ));
      logger.warn(
        { issueId: candidate.id, runId: run.id, error: error instanceof Error ? error.name : "unknown" },
        "M2 issue score refresh failed; cached score kept",
      );
      if (options.stopOnProviderFailure) break;
      continue;
    }

    if (!measured) {
      unscored += 1;
      continue;
    }
    const sameValue = claimed.score !== null &&
      claimed.score === measured.score &&
      claimed.scoreAsOf !== null &&
      claimed.scoreAsOf.getTime() === measured.scoreAsOf.getTime();
    if (sameValue) {
      // The throttle mark already advanced at claim. The accepted value and
      // its `scoreSyncedAt` stay exactly as they were, so a successful probe
      // with no new data does not churn the row.
      unchanged += 1;
      continue;
    }

    // A single compare-and-set claim, then a single compare-and-set publish:
    // no provider call runs inside a database transaction, and a failure here
    // leaves the claim's throttle mark in place for the next window.
    const acceptedAt = clock();
    const [written] = await db.update(issues).set({
      score: measured.score,
      scoreAsOf: measured.scoreAsOf,
      scoreSyncedAt: acceptedAt,
      scoreSyncCheckedAt: acceptedAt,
    }).where(and(
      eq(issues.id, candidate.id),
      eq(issues.companyId, companyId),
      remoteEligibleIssueSql(),
      eq(issues.scoreSyncCheckedAt, claimAt),
      sql`${latestEligibleRunSql(companyId, candidate.id)} = ${run.id}`,
    )).returning({ id: issues.id });
    if (written) refreshed += 1;
    else raced += 1;
  }

  return {
    candidates: candidates.length,
    refreshed,
    unchanged,
    unscored,
    failed,
    raced,
    sentBackRepaired,
  };
}

/**
 * True when a score refresh or a local count repair is already due. An issue
 * with no finished run is not pending: there is nothing to ask Langfuse yet.
 */
export async function hasDueM2IssueSync(
  db: Db,
  companyId: string,
  at: Date,
  options: { scores?: boolean; staleCounts?: boolean } = {},
): Promise<boolean> {
  const company = companyIdentifier(companyId);
  const staleCounts = options.staleCounts ?? await hasStaleSentBackCounts(db, company);
  if (staleCounts) return true;
  if (options.scores === false) return false;

  const cutoff = new Date(at.getTime() - SCORE_REFRESH_MS);
  const [scoreWork] = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, company),
    remoteEligibleIssueSql(),
    or(isNull(issues.scoreSyncCheckedAt), lte(issues.scoreSyncCheckedAt, cutoff)),
    eligibleRunExistsSql(company),
  )).limit(1);
  return Boolean(scoreWork);
}

/**
 * The next moment score work could run, or null when this company has no
 * finished run to score. Count repair is due immediately.
 */
export async function nextM2IssueSyncAt(
  db: Db,
  companyId: string,
  options: { scores?: boolean; staleCounts?: boolean } = {},
): Promise<number | null> {
  const company = companyIdentifier(companyId);
  const staleCounts = options.staleCounts ?? await hasStaleSentBackCounts(db, company);
  if (staleCounts) return Date.now();
  if (options.scores === false) return null;

  const [row] = await db.select({
    checkedAt: sql<Date | null>`min(${issues.scoreSyncCheckedAt})`,
    hasNull: sql<boolean>`bool_or(${issues.scoreSyncCheckedAt} is null)`,
  }).from(issues).where(and(
    eq(issues.companyId, company),
    remoteEligibleIssueSql(),
    eligibleRunExistsSql(company),
  ));
  if (!row) return null;
  if (row.hasNull) return Date.now();
  return row.checkedAt ? new Date(row.checkedAt).getTime() + SCORE_REFRESH_MS : null;
}

export type M2IssueSyncWorkerOptions = {
  companyId: string;
  reader: M2IssueScoreReader | null;
  /** False during idle drain, warm standby, or shutdown. */
  canRun: () => boolean;
  now?: () => Date;
};

type Coordinator = Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">;

/**
 * A company-scoped worker, not a global sweep. It does not query while the
 * deployment is draining; the next wake is memory-only.
 */
export function registerM2IssueSyncWork(
  db: Db,
  coordinator: Coordinator,
  options: M2IssueSyncWorkerOptions,
) {
  const now = options.now ?? (() => new Date());
  const scores = options.reader !== null;
  let nextAt: number | null = null;
  let remoteCoolDownUntil = 0;

  return coordinator.register(DELIVERY_QUEUES.m2IssueSync, {
    retryMs: WORKER_RETRY_MS,
    pausePassiveMaintenance: true,
    async run(signal) {
      if (signal.aborted || !options.canRun()) return;
      const startedAt = now();
      const cooling = scores && startedAt.getTime() < remoteCoolDownUntil;
      const summary = await syncM2IssueScores(db, {
        companyId: options.companyId,
        // A notification still runs local count repair while the provider is
        // cooling down; it cannot bypass the remote cool-down.
        reader: cooling ? null : options.reader,
        now,
        canStartAttempt: () => !signal.aborted && options.canRun(),
        stopOnProviderFailure: true,
      });
      if (!cooling && scores && summary.failed > 0) {
        remoteCoolDownUntil = now().getTime() + PROVIDER_COOL_DOWN_MS;
      }
    },
    async hasPending() {
      if (!options.canRun()) {
        nextAt = now().getTime() + WORKER_RETRY_MS;
        return false;
      }
      const probe = now();
      const probeMs = probe.getTime();
      const cooling = scores && probeMs < remoteCoolDownUntil;
      const remoteAllowed = scores && !cooling;
      // One stale-count read per probe cycle, shared by readiness and deadline.
      const staleCounts = await hasStaleSentBackCounts(db, options.companyId);
      const pending = await hasDueM2IssueSync(db, options.companyId, probe, {
        scores: remoteAllowed,
        staleCounts,
      });
      const deadline = await nextM2IssueSyncAt(db, options.companyId, {
        scores: remoteAllowed,
        staleCounts,
      });
      // A due batch retries on the worker interval, never on an immediate
      // zero-delay bounce that would defeat the coordinator's retry pacing.
      // While the provider cools down, a count-free probe waits for the end of
      // the cool-down rather than waking early.
      nextAt = pending
        ? probeMs + WORKER_RETRY_MS
        : cooling
          ? Math.max(deadline ?? remoteCoolDownUntil, remoteCoolDownUntil)
          : deadline ?? probeMs + WORKER_FALLBACK_MS;
      return pending;
    },
    nextRunAt: () => nextAt,
  });
}

export type M2IssueSyncConfiguredWorker = {
  stop: () => Promise<void>;
  ready: Promise<unknown>;
  wake: () => void;
};

/**
 * Register from deployment configuration. A valid M2 company with invalid
 * provider settings still registers a local-only worker, so durable sent-back
 * counts keep catching up without a single remote call. Without a usable
 * company there is no scope to sweep.
 */
export function registerConfiguredM2IssueSyncWork(
  db: Db,
  coordinator: Coordinator,
  options: { canRun: () => boolean; env?: NodeJS.ProcessEnv },
): M2IssueSyncConfiguredWorker | null {
  const env = options.env ?? process.env;
  const companyId = env.PAPERCLIP_M2_LANGFUSE_COMPANY_ID?.trim();
  if (!companyId) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(companyId)) {
    logger.warn("M2 issue score sync requires a company UUID; scores will stay cached");
    return null;
  }

  let reader: M2IssueScoreReader | null = null;
  try {
    validateM2IssueScoreConfiguration(env);
    reader = createM2IssueScoreReader(env);
  } catch {
    logger.warn({ companyId }, "M2 issue score sync is not configured; sent-back counts still repair locally");
  }

  return registerM2IssueSyncWork(db, coordinator, {
    companyId,
    reader,
    canRun: options.canRun,
  });
}
