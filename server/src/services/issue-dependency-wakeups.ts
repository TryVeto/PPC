import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import { readRunCancellation } from "./run-cancellation.js";
import { isAcknowledgedNativeStop } from "./acknowledged-native-stop.js";
import { logger } from "../middleware/logger.js";

export const ISSUE_BLOCKERS_RESOLVED_WAKE_REASON = "issue_blockers_resolved";

export const ISSUE_CHILDREN_COMPLETED_WAKE_REASON = "issue_children_completed";

const DEPENDENCY_RESOLVED_WAKE_REASONS = [ISSUE_BLOCKERS_RESOLVED_WAKE_REASON, ISSUE_CHILDREN_COMPLETED_WAKE_REASON];

export const dependencyResolvedWakePayloadSql =
  sql`${agentWakeupRequests.payload}#>>'{_paperclipWakeContext,wakeReason}' in (${sql.join(
    DEPENDENCY_RESOLVED_WAKE_REASONS.map(reason => sql`${reason}`), sql`, `)})`;

export function isDependencyResolvedWakePayload(payload: Record<string, unknown> | null | undefined): boolean {
  const context = payload?._paperclipWakeContext;
  return context !== null && typeof context === "object" && !Array.isArray(context)
    && DEPENDENCY_RESOLVED_WAKE_REASONS.includes(String((context as Record<string, unknown>).wakeReason));
}

/**
 * Whether moving an issue into `blocked` should immediately wake its assignee
 * because every recorded blocker is already resolved ("blockers restored").
 *
 * The assignee agent blocking its own issue is declaring a wait on something
 * outside the blocker graph (a pending confirmation, a human action). Waking it
 * straight back made it re-block in a loop: every re-block stamps a new
 * `blockedTransitionAt`, so the ready-state dedup key never matched and the
 * agent was woken again on each run (five wakes in four minutes observed).
 * Board or other-actor transitions and assignee changes still wake, and the
 * dependency backstop still covers a genuinely stranded issue.
 */
export function shouldWakeOnRestoredBlockedDependency(input: {
  previousStatus: string;
  nextStatus: string;
  previousAssigneeAgentId: string | null;
  nextAssigneeAgentId: string | null;
  blockerSetEdited: boolean;
  actorType: string;
  actorAgentId: string | null;
}): boolean {
  if (input.nextStatus !== "blocked" || !input.nextAssigneeAgentId) return false;
  const assigneeChanged = input.previousAssigneeAgentId !== input.nextAssigneeAgentId;
  if (input.previousStatus === "blocked" && !input.blockerSetEdited && !assigneeChanged) return false;
  const selfBlockedByAssignee =
    input.actorType === "agent" &&
    input.actorAgentId !== null &&
    input.actorAgentId === input.nextAssigneeAgentId &&
    !assigneeChanged;
  return !selfBlockedByAssignee;
}

// A wake counts as "already delivered or in flight for the current ready state"
// for these statuses. The level-triggered state key uses this full set so that
// one wake for a ready state suppresses further wakes for the SAME state. This
// bounds reconciliation: after one wake, later passes find the completed row.
const IDEMPOTENT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
  "completed",
] as const;

// A wake counts as "still in flight" for these statuses. The `completed` status
// is not in this set on purpose. Dependency readiness is level-triggered, so a
// historical completed per-edge wake must never suppress a new wake for the
// current ready state. The dedup uses this set only for the legacy per-edge key
// and for old no-cycle state keys that are still queued after a deploy.
const IN_FLIGHT_DEPENDENCY_WAKE_STATUSES = [
  "queued",
  "deferred_issue_execution",
  "claimed",
] as const;

const IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IDEMPOTENT_DEPENDENCY_WAKE_STATUSES);
const IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET = new Set<string>(IN_FLIGHT_DEPENDENCY_WAKE_STATUSES);

export type IssueBlockersResolvedWakeCycleInput = Date | string | null | undefined;

export type IssueBlockersResolvedReadyStateInput = {
  dependentIssueId: string;
  blockerIssueIds: string[];
  blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
};

/**
 * Canonical blocked-cycle stamp for the dependency-ready state key.
 * `blockedTransitionAt` is UTC ISO-8601, or `none` when the dependent has no
 * recorded transition into `blocked`.
 */
export function formatIssueBlockersResolvedWakeCycle(
  blockedTransitionAt: IssueBlockersResolvedWakeCycleInput,
): string {
  if (blockedTransitionAt == null || blockedTransitionAt === "") return "none";
  const parsed = blockedTransitionAt instanceof Date
    ? blockedTransitionAt
    : new Date(blockedTransitionAt);
  if (Number.isNaN(parsed.getTime())) return "none";
  return parsed.toISOString();
}

function uniqueSortedBlockerIssueIds(blockerIssueIds: string[]): string[] {
  return [...new Set(blockerIssueIds.filter(Boolean))].sort();
}

function hashBlockerReadyStateDigest(sortedBlockerIssueIds: string[], cycle: string | null): string {
  const payload = cycle == null
    ? sortedBlockerIssueIds.join(",")
    : `${sortedBlockerIssueIds.join(",")}\n${cycle}`;
  return createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

function buildStateKey(dependentIssueId: string, digest: string, blockerCount: number): string {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    "state",
    dependentIssueId,
    String(blockerCount),
    digest,
  ].join(":");
}

/**
 * Legacy per-edge idempotency key. One key encodes a single resolved blocker
 * edge `issue_blockers_resolved:{dependentIssueId}:{resolvedBlockerIssueId}`.
 * The dedup keeps this format only to read wake rows written before the
 * level-triggered state key existed.
 */
export function buildIssueBlockersResolvedWakeIdempotencyKey(input: {
  dependentIssueId: string;
  resolvedBlockerIssueId: string;
}) {
  return [
    ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    input.dependentIssueId,
    input.resolvedBlockerIssueId,
  ].join(":");
}

/**
 * Pre-cycle level-triggered key. Rows written before the ready state included
 * `blockedTransitionAt` hashed only the sorted blocker ids. Lookup still reads
 * this format so an in-flight deploy-overlap wake can suppress a duplicate.
 */
export function buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input: {
  dependentIssueId: string;
  blockerIssueIds: string[];
}) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds, null),
    sortedBlockerIssueIds.length,
  );
}

/**
 * Level-triggered idempotency key. One key encodes the full set of blockers that
 * defines the current dependency-ready state plus the dependent's current
 * blocked cycle (`blockedTransitionAt`, or `none`). Two wakes for the same ready
 * state share the key. A wake from an earlier blocked cycle has a different
 * cycle stamp, so it produces a different key and never suppresses the current
 * wake. All three emit paths (route-time, finalize-time, periodic backstop) use
 * this key so they share one idempotency rule.
 */
export function buildIssueBlockersResolvedWakeStateKey(input: IssueBlockersResolvedReadyStateInput) {
  const sortedBlockerIssueIds = uniqueSortedBlockerIssueIds(input.blockerIssueIds);
  const cycle = formatIssueBlockersResolvedWakeCycle(input.blockedTransitionAt);
  return buildStateKey(
    input.dependentIssueId,
    hashBlockerReadyStateDigest(sortedBlockerIssueIds, cycle),
    sortedBlockerIssueIds.length,
  );
}

function parseWakeCycleDate(blockedTransitionAt: IssueBlockersResolvedWakeCycleInput): Date | null {
  if (blockedTransitionAt == null || blockedTransitionAt === "") return null;
  const parsed = blockedTransitionAt instanceof Date
    ? blockedTransitionAt
    : new Date(blockedTransitionAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

/**
 * Whether the run's cancellation is an accepted operator Stop: a person stopped
 * it and the server finished honouring that. An accepted Stop is durable
 * intent, so the task must not start again until somebody explicitly retries or
 * resumes it.
 *
 * A native Stop counts only when the canonical acknowledged-native-stop receipt
 * proves this exact run was stopped by a user: the intent names the run, the
 * company and the issue, the acknowledgement was dispatched with its audit
 * evidence, and the user is the actor. A bare `dispatchState` (a queued message
 * interrupt, a reassignment, a system or budget cancellation) does not park the
 * task; those carry their own wake.
 *
 * A legacy Stop counts when the durable cancellation record names a person
 * (`source: operator`, `expected: true`, initiator `user`) AND one of:
 * - the execution cancellation reached `acknowledged`;
 * - it is the accepted queued Stop the wake-queue release also recognizes: a
 *   legacy run cancelled before its runtime was resolved and before any start,
 *   process or provider work (so there is no execution to acknowledge).
 * Actor attribution alone never parks the task, and a failed run never does.
 */
export function isAcceptedOperatorStop(run: {
  id: string;
  companyId: string;
  status: string;
  nativeIssueId: string | null;
  runtimeMode: string;
  runtimeModeResolvedAt: Date | null;
  startedAt: Date | null;
  processStartedAt: Date | null;
  processPid: number | null;
  processGroupId: number | null;
  resultJson: Record<string, unknown> | null | undefined;
}): boolean {
  if (run.status !== "cancelled") return false;
  const resultJson = run.resultJson;
  if (!resultJson || typeof resultJson !== "object") return false;
  const nativeCancellation = resultJson.nativeCancellation;
  if (nativeCancellation && typeof nativeCancellation === "object" && !Array.isArray(nativeCancellation)) {
    return isAcknowledgedNativeStop({
      id: run.id,
      companyId: run.companyId,
      status: run.status,
      nativeIssueId: run.nativeIssueId,
      resultJson,
    });
  }
  const cancellation = readRunCancellation(resultJson);
  // A message that interrupted the turn is new direction, not a Stop; the
  // message's own wake carries the continuation.
  if (cancellation?.source !== "operator" || cancellation.expected !== true ||
      cancellation.initiator.type !== "user") return false;
  const executionCancellation = resultJson.executionCancellation;
  const executionState = executionCancellation && typeof executionCancellation === "object"
    && !Array.isArray(executionCancellation)
    ? (executionCancellation as Record<string, unknown>).state
    : null;
  if (executionState === "acknowledged") return true;
  // The accepted queued Stop the wake-queue release also recognizes: the run
  // was cancelled in legacy mode before its runtime was resolved and before any
  // process or provider work, so nothing was ever started to acknowledge. A
  // pending preparation (runtime resolved, or a start/process recorded) is not
  // this state and stays unaccepted.
  const acceptedQueuedStop = run.runtimeMode === "legacy" &&
    run.runtimeModeResolvedAt === null &&
    run.startedAt === null &&
    run.processStartedAt === null &&
    run.processPid === null &&
    run.processGroupId === null;
  return acceptedQueuedStop;
}

export type ParkingOperatorStop = {
  runId: string;
  wakeId: string | null;
  idempotencyKey: string | null;
  stoppedAt: Date;
};

/**
 * Whether the issue is held by an accepted operator Stop: a person stopped its
 * latest run and nothing has started since. The reason that produced the
 * stopped run does not have to be the wake being emitted now — a person who
 * stops an `issue_children_completed` run also stops the
 * `issue_blockers_resolved` wake the backstop would emit next, and the same
 * holds for continuation and disposition-repair wakes.
 *
 * The hold is keyed by the issue alone. A blocked cycle that changed on its own
 * does not lift it, because only a person can mean "start this again"; a newer
 * run (an explicit Retry or Resume) is what lifts it.
 *
 * Prefilter on the canonical issue binding and read receipt candidates in
 * small pages. Invalid receipts must never hide an older accepted Stop.
 */
// Bounded keyset window. The SQL prefilter is coarser than the canonical
// acceptance check (a native receipt can name another run), so pages are read
// until the newest candidate the canonical check accepts is found.
const STOP_CANDIDATE_PAGE_SIZE = 20;

async function readStopCandidates(
  db: Db,
  input: { companyId: string; dependentIssueId: string },
  acceptedStopShape: ReturnType<typeof sql>,
  cursor: { at: string; id: string } | null,
) {
  return db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      runtimeMode: heartbeatRuns.runtimeMode,
      runtimeModeResolvedAt: heartbeatRuns.runtimeModeResolvedAt,
      startedAt: heartbeatRuns.startedAt,
      processStartedAt: heartbeatRuns.processStartedAt,
      processPid: heartbeatRuns.processPid,
      processGroupId: heartbeatRuns.processGroupId,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
      stopOrder: sql<string>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt})::text`,
      resultJson: heartbeatRuns.resultJson,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      // The canonical run-task binding. `nativeIssueId` runs also carry it.
      eq(heartbeatRuns.issueId, input.dependentIssueId),
      eq(heartbeatRuns.status, "cancelled"),
      acceptedStopShape,
      cursor
        ? sql`(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}), ${heartbeatRuns.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
        : undefined,
    ))
    .orderBy(desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt})`), desc(heartbeatRuns.id))
    .limit(STOP_CANDIDATE_PAGE_SIZE);
}

export async function findParkingOperatorStopForReadyState(
  db: Db,
  input: {
    companyId: string;
    dependentIssueId: string;
  },
): Promise<ParkingOperatorStop | null> {
  const acceptedStopShape = sql`(
    (
      ${heartbeatRuns.resultJson} -> 'nativeCancellation' ->> 'dispatchState' = 'acknowledged'
      and ${heartbeatRuns.resultJson} -> 'nativeCancellation' -> 'dispatched' = 'true'::jsonb
      and ${heartbeatRuns.resultJson} ->> 'cancelledByActorType' = 'user'
      and coalesce(${heartbeatRuns.resultJson} ->> 'cancelledByUserId', '') <> ''
    )
    or (
      ${heartbeatRuns.resultJson} -> 'cancellation' ->> 'source' = 'operator'
      and ${heartbeatRuns.resultJson} -> 'cancellation' ->> 'expected' = 'true'
      and ${heartbeatRuns.resultJson} -> 'cancellation' -> 'initiator' ->> 'type' = 'user'
    )
  )`;
  // Keep the database timestamp precision across page boundaries.
  let cursor: { at: string; id: string } | null = null;
  let candidate: Awaited<ReturnType<typeof readStopCandidates>>[number] | undefined;
  while (!candidate) {
    const rows = await readStopCandidates(db, input, acceptedStopShape, cursor);
    candidate = rows.find((run) => isAcceptedOperatorStop(run));
    const last = rows[rows.length - 1];
    if (!last || rows.length < STOP_CANDIDATE_PAGE_SIZE) break;
    cursor = { at: last.stopOrder, id: last.id };
  }
  if (!candidate) return null;
  const stoppedAt = candidate.finishedAt ?? candidate.createdAt;
  if (!stoppedAt) return null;

  // Only a genuine explicit reactivation lifts the hold: an on-demand manual
  // run, a task Retry, or an explicit continuation. Use the persisted user
  // wake's request time; when its run starts cannot confer authority.
  const [reactivation] = await db
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.issueId, input.dependentIssueId),
      ne(heartbeatRuns.id, candidate.id),
      sql`exists (
        select 1 from ${agentWakeupRequests} w
        where w.id = ${heartbeatRuns.wakeupRequestId}
          and w.company_id = ${heartbeatRuns.companyId}
          and w.requested_by_actor_type = 'user'
          and w.requested_at > ${candidate.stopOrder}::timestamptz
          and (
            w.payload -> 'manualUserWake' = 'true'::jsonb
            or ${heartbeatRuns.contextSnapshot} ->> 'taskRetryRequestId' is not null
            or jsonb_typeof(${heartbeatRuns.contextSnapshot} -> 'explicitUserContinuation') = 'object'
            or (
              ${heartbeatRuns.contextSnapshot} -> 'resumeIntent' = 'true'::jsonb
              and ${heartbeatRuns.contextSnapshot} ->> 'source' in ('issue.comment', 'issue.comment.reopen', 'issue.status_change', 'issue.update')
              and w.reason in ('issue_commented', 'issue_reopened_via_comment', 'issue_status_changed', 'issue_assigned')
            )
          )
      )`,
    ))
    .limit(1);
  if (reactivation) return null;

  const [wake] = await db
    .select({
      id: agentWakeupRequests.id,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      requestedAt: agentWakeupRequests.requestedAt,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.runId, candidate.id),
    ))
    .orderBy(agentWakeupRequests.requestedAt)
    .limit(1);
  return {
    runId: candidate.id,
    wakeId: wake?.id ?? null,
    idempotencyKey: wake?.idempotencyKey ?? null,
    stoppedAt,
  };
}

function wakeCoversIssueBlockersResolvedReadyState(
  wake: {
    status: string;
    idempotencyKey: string | null;
    requestedAt: Date;
  },
  keys: {
    cycleKey: string;
    oldStateKey: string;
    legacyKeys: Set<string>;
    blockedTransitionAt: Date | null;
  },
): boolean {
  const idempotencyKey = wake.idempotencyKey;
  if (!idempotencyKey) return false;

  if (idempotencyKey === keys.cycleKey) {
    return IDEMPOTENT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status);
  }

  if (idempotencyKey === keys.oldStateKey) {
    if (IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status)) return true;
    if (wake.status !== "completed") return false;
    if (!keys.blockedTransitionAt) return true;
    return wake.requestedAt.getTime() >= keys.blockedTransitionAt.getTime();
  }

  if (keys.legacyKeys.has(idempotencyKey)) {
    return IN_FLIGHT_DEPENDENCY_WAKE_STATUS_SET.has(wake.status);
  }

  return false;
}

/**
 * Find a wake that already covers the current dependency-ready state of the
 * dependent issue. The check is level-triggered and cycle-aware:
 *
 * - The cycle-aware state key matches a wake in any idempotent status
 *   (including `completed`). This suppresses a duplicate for the SAME ready
 *   state, including the current blocked cycle.
 * - A person's accepted Stop parks the whole ready state, whatever wake reason
 *   produced the stopped run: a person who stopped the children-completed run
 *   also stopped the blockers-resolved wake the backstop would emit next. Only
 *   a newer run (an explicit Retry or Resume) lifts the park; an automatically
 *   stamped blocked cycle does not.
 * - The old no-cycle state key matches in-flight statuses (deploy overlap),
 *   or a `completed` wake whose `requestedAt` is at or after the current
 *   `blockedTransitionAt` (same cycle). A completed old-key wake from a
 *   previous cycle does not suppress.
 * - Each legacy per-edge key matches only a wake that is still in flight.
 *
 * Returns the first matching wake or `null`.
 */
export async function findExistingIssueBlockersResolvedWakeForReadyState(
  db: Db,
  input: {
    companyId: string;
    dependentIssueId: string;
    blockerIssueIds: string[];
    blockedTransitionAt?: IssueBlockersResolvedWakeCycleInput;
  },
) {
  const cycleKey = buildIssueBlockersResolvedWakeStateKey(input);
  const oldStateKey = buildIssueBlockersResolvedWakeStateKeyWithoutCycle(input);
  const legacyKeyList = [
    ...new Set(
      input.blockerIssueIds
        .filter(Boolean)
        .map((resolvedBlockerIssueId) =>
          buildIssueBlockersResolvedWakeIdempotencyKey({
            dependentIssueId: input.dependentIssueId,
            resolvedBlockerIssueId,
          }),
        ),
    ),
  ];
  const lookupKeys = [...new Set([cycleKey, oldStateKey, ...legacyKeyList])];
  const blockedTransitionAt = parseWakeCycleDate(input.blockedTransitionAt);

  const rows = await db
    .select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      requestedAt: agentWakeupRequests.requestedAt,
    })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        inArray(agentWakeupRequests.idempotencyKey, lookupKeys),
      ),
    );

  const covering = rows.find((row) =>
    wakeCoversIssueBlockersResolvedReadyState(row, {
      cycleKey,
      oldStateKey,
      legacyKeys: new Set(legacyKeyList),
      blockedTransitionAt,
    }),
  );
  if (covering) return covering;

  const parking = await findParkingOperatorStopForReadyState(db, {
    companyId: input.companyId,
    dependentIssueId: input.dependentIssueId,
  });
  if (!parking) return null;
  return {
    id: parking.wakeId ?? parking.runId,
    status: "cancelled",
    idempotencyKey: parking.idempotencyKey,
    requestedAt: parking.stoppedAt,
  };
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function hasUnfinishedBlockers(dbOrTx: Db | DbTransaction, task: { companyId: string; id: string }): Promise<boolean> {
  try {
    return await dbOrTx.transaction(async (read) => (await read
      .select({ blockerId: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(and(
        eq(issueRelations.companyId, task.companyId),
        eq(issueRelations.relatedIssueId, task.id),
        eq(issueRelations.type, "blocks"),
        ne(issues.status, "done"),
      ))
      .limit(1)).length > 0);
  } catch (err) {
    logger.warn({ err, issueId: task.id }, "failed to read task blockers");
    return false;
  }
}
