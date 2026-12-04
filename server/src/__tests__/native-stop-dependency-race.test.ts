import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companies,
  authUsers,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Native Stop race test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
  findExistingIssueBlockersResolvedWakeForReadyState,
  findParkingOperatorStopForReadyState,
} from "../services/issue-dependency-wakeups.ts";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_DEPENDENCY_TEST_DATABASE_URL");
const embeddedPostgresSupport = external
  ? { supported: true, reason: undefined }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function waitUntilAdapterRuns(count: number, timeoutMs = 10_000) {
  return waitForCondition(async () => mockAdapterExecute.mock.calls.length >= count, timeoutMs);
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres native Stop dependency race tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/**
 * The durable shape an accepted board Stop writes on a legacy run (verified on
 * the MES-26 incident): the operator cancellation record is `expected` and the
 * execution cancellation was acknowledged, with the user named as the actor.
 */
function legacyOperatorStopResultJson(userId: string, recordedAt: Date) {
  return {
    cancelledByActorType: "user",
    cancelledByUserId: userId,
    executionCancellation: { state: "acknowledged", requestedAt: recordedAt.toISOString(), acknowledgedAt: recordedAt.toISOString() },
    cancellation: {
      source: "operator",
      expected: true,
      initiator: { type: "user", id: userId },
      reason: "Cancelled by a board operator",
      recordedAt: recordedAt.toISOString(),
    },
  };
}

/** An acknowledged native Stop receipt, the only native shape that parks a task. */
function nativeStopResultJson(input: {
  runId: string;
  companyId: string;
  issueId: string;
  userId: string;
  dispatchState: "acknowledged" | "pending";
}) {
  return {
    cancelledByActorType: "user",
    cancelledByUserId: input.userId,
    nativeCancellation: {
      schema: "paperclip.native-cancellation.v1",
      intentId: `native-cancellation:${randomUUID()}`,
      intentAuditId: randomUUID(),
      acknowledgementAuditId: input.dispatchState === "acknowledged" ? randomUUID() : null,
      companyId: input.companyId,
      runId: input.runId,
      issueId: input.issueId,
      scope: "run",
      reasonCode: "cancellation_run_only",
      effects: ["release_run_resources"],
      dispatchState: input.dispatchState,
      dispatched: input.dispatchState === "acknowledged",
      recordedAt: new Date().toISOString(),
    },
  };
}

describeEmbeddedPostgres("native Stop parks a dependency-ready issue", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-native-stop-dependency-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 60_000);

  afterEach(async () => {
    await heartbeatService(db).drainActiveRunExecutions();
    vi.clearAllMocks();
    runningProcesses.clear();
    await db.delete(activityLog);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(workspaceOperations);
    await db.delete(issueComments);
    await db.delete(issueThreadInteractions);
    await db.delete(issueRelations);
    await db.delete(issueRecoveryActions);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companySkills);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 30_000);

  const blockedTransitionAt = new Date("2026-12-01T00:00:00.000Z");

  async function seedDependencyFixture() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const ownerUserId = randomUUID();
    const blockedIssueId = randomUUID();
    const blockerIssueId = randomUUID();
    const issuePrefix = `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Native Stop Co",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: ownerUserId,
      name: "Fixture owner",
      email: `${ownerUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerUserId,
      membershipRole: "owner",
      status: "active",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Build owner",
      role: "engineer",
      status: "idle",
      adapterType: "test_adapter",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: blockedIssueId,
        companyId,
        title: "Dependency-ready parent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        blockedTransitionAt,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: blockerIssueId,
        companyId,
        title: "Completed blocker",
        status: "done",
        priority: "medium",
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    return { companyId, agentId, ownerUserId, blockedIssueId, blockerIssueId };
  }

  const runsForIssue = async (companyId: string, issueId: string) =>
    db
      .select()
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        sql`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot} ->> 'issueId') = ${issueId}`,
      ))
      .orderBy(heartbeatRuns.createdAt, heartbeatRuns.id);

  /**
   * A dependency-ready wake whose run a person stopped. The wake keeps its own
   * reason and idempotency key, exactly like the incident: the stopped run was
   * `issue_children_completed` and had no `issue_blockers_resolved` state key.
   */
  async function seedStoppedDependencyWake(input: {
    companyId: string;
    agentId: string;
    blockedIssueId: string;
    blockerIssueId: string;
    runtimeMode: "legacy" | "native";
    wakeReason: string;
    wakeSource: string;
    startedAt: Date;
    finishedAt: Date;
    resultJson: (runId: string) => Record<string, unknown>;
  }) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      issueId: input.blockedIssueId,
      scopeKind: "issue",
      status: "cancelled",
      errorCode: "cancelled",
      runtimeMode: input.runtimeMode,
      nativeIssueId: input.runtimeMode === "native" ? input.blockedIssueId : null,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      createdAt: input.startedAt,
      contextSnapshot: { issueId: input.blockedIssueId, wakeReason: input.wakeReason, source: input.wakeSource },
      resultJson: input.resultJson(runId),
    });
    await db.insert(agentWakeupRequests).values({
      companyId: input.companyId,
      agentId: input.agentId,
      source: input.wakeSource,
      triggerDetail: "system",
      reason: input.wakeReason,
      requestedByActorType: "system",
      requestedByActorId: "fixture",
      idempotencyKey: `${input.wakeReason}:${input.blockedIssueId}:${input.blockerIssueId}`,
      status: "cancelled",
      runId,
      payload: { issueId: input.blockedIssueId, resolvedBlockerIssueId: input.blockerIssueId },
    });
    return runId;
  }

  it("does not let the dependency backstop re-run a task after an accepted legacy operator Stop", async () => {
    // The verified MES-26 incident: the first (legacy) run was an
    // `issue_children_completed` wake a board user stopped, and 2s later the
    // `issue_graph_liveness.backstop` queued `issue_blockers_resolved` again.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });
    const runs = await runsForIssue(fixture.companyId, fixture.blockedIssueId);

    expect(result.checked).toBe(1);
    expect(result.notReadySkipped).toBe(0);
    expect(result.existingWakeSkipped).toBe(1);
    expect(result.healed).toBe(0);
    expect(runs.map((run) => run.status)).toEqual(["cancelled"]);
    expect(runs[0]!.resultJson).toMatchObject({ cancellation: { source: "operator", expected: true } });
  }, 30_000);

  it("parks the ready state for an acknowledged native Stop", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "native",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => nativeStopResultJson({
        runId,
        companyId: fixture.companyId,
        issueId: fixture.blockedIssueId,
        userId: fixture.ownerUserId,
        dispatchState: "acknowledged",
      }),
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });
    const runs = await runsForIssue(fixture.companyId, fixture.blockedIssueId);

    expect(result.existingWakeSkipped).toBe(1);
    expect(result.healed).toBe(0);
    expect(runs).toHaveLength(1);
  }, 30_000);

  it("does not park the ready state for a native Stop that was only requested", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "native",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => nativeStopResultJson({
        runId,
        companyId: fixture.companyId,
        issueId: fixture.blockedIssueId,
        userId: fixture.ownerUserId,
        dispatchState: "pending",
      }),
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });

    expect(result.existingWakeSkipped).toBe(0);
    expect(result.healed).toBe(1);
  }, 30_000);

  it("does not park the ready state for a cancellation nobody asked for", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: () => ({
        cancelledByActorType: "system",
        cancellation: {
          source: "provider",
          expected: false,
          initiator: { type: "provider" },
          reason: "Provider cancelled execution",
          recordedAt: new Date("2026-12-01T01:07:01.650Z").toISOString(),
        },
      }),
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });

    expect(result.existingWakeSkipped).toBe(0);
    expect(result.healed).toBe(1);
  }, 30_000);

  it("lifts the park once a newer run exists", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    // The board's Retry started a fresh, explicitly requested run after the
    // Stop, with the persisted wake that proves a person asked for it.
    const [retryWake] = await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "retry_failed_run",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      status: "claimed",
      requestedAt: new Date("2026-12-01T01:08:00.000Z"),
      payload: { issueId: fixture.blockedIssueId },
    }).returning();
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "succeeded",
      runtimeMode: "legacy",
      invocationSource: "on_demand",
      triggerDetail: "manual",
      wakeupRequestId: retryWake!.id,
      startedAt: new Date("2026-12-01T01:08:00.000Z"),
      finishedAt: new Date("2026-12-01T01:09:00.000Z"),
      createdAt: new Date("2026-12-01T01:08:00.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId, taskRetryRequestId: randomUUID() },
      resultJson: { summary: "Retried run." },
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });

    expect(result.existingWakeSkipped).toBe(0);
    expect(result.healed).toBe(1);
  }, 30_000);

  it("does not let a newer non-authoritative cancellation mask an older accepted Stop", async () => {
    const fixture = await seedDependencyFixture();
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T00:50:00.000Z"),
      finishedAt: new Date("2026-12-01T00:51:00.000Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T00:51:00.000Z")),
        runId,
      }),
    });
    // A newer cancellation that merely has a startup receipt (a budget pause)
    // matches the coarse prefilter but is not a person's Stop.
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "cancelled",
      errorCode: "budget_pause",
      runtimeMode: "legacy",
      finishedAt: new Date("2026-12-01T00:55:00.000Z"),
      createdAt: new Date("2026-12-01T00:54:00.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId },
      resultJson: {
        startupCancellation: { errorCode: "budget_pause", requestedAt: new Date("2026-12-01T00:55:00.000Z").toISOString() },
      },
    });

    expect(await findParkingOperatorStopForReadyState(db, {
      companyId: fixture.companyId,
      dependentIssueId: fixture.blockedIssueId,
    })).not.toBeNull();
  }, 30_000);

  it.each([false, true])("holds a stale queued claim after Stop (manual: %s)", async (manual) => {
    const fixture = await seedDependencyFixture();
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T00:50:00.000Z"),
      finishedAt: new Date("2026-12-01T00:51:00.000Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T00:51:00.000Z")),
        runId,
      }),
    });
    // A person requesting a run before Stop cannot authorize a start after it.
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: fixture.companyId, agentId: fixture.agentId, status: "queued",
      source: manual ? "on_demand" : "automation",
      triggerDetail: manual ? "manual" : "system",
      requestedByActorType: manual ? "user" : "system",
      requestedByActorId: manual ? fixture.ownerUserId : null,
      requestedAt: new Date("2026-12-01T00:50:30.000Z"),
      payload: { issueId: fixture.blockedIssueId, ...(manual ? { manualUserWake: true } : {}) },
    }).returning();
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "queued",
      runtimeMode: "legacy",
      invocationSource: manual ? "on_demand" : "automation",
      triggerDetail: manual ? "manual" : "system",
      wakeupRequestId: wake!.id,
      createdAt: new Date("2026-12-01T00:52:00.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId, ...(manual ? { manualUserWake: true } : { wakeReason: "issue_continuation_needed" }) },
      resultJson: null,
    }).returning();

    expect(await findParkingOperatorStopForReadyState(db, {
      companyId: fixture.companyId,
      dependentIssueId: fixture.blockedIssueId,
    })).not.toBeNull();
    await heartbeatService(db).resumeQueuedRunsForAgent(fixture.companyId, fixture.agentId);
    const [persisted] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    expect(persisted).toMatchObject({ status: "queued", startedAt: null });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
  }, 30_000);

  it("refuses an automatic dependency wake admitted after the Stop", async () => {
    // The backstop can pass its readiness check just before the Stop commits.
    // Admission runs inside the issue-locked transaction, so the same Stop must
    // still deny a wake that reaches it.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
      requestedByActorType: "system",
      requestedByActorId: "issue_graph_liveness_backstop",
      payload: { issueId: fixture.blockedIssueId, resolvedBlockerIssueId: fixture.blockerIssueId },
      contextSnapshot: { issueId: fixture.blockedIssueId, wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON },
    });

    expect(run).toBeNull();
    expect(await runsForIssue(fixture.companyId, fixture.blockedIssueId)).toHaveLength(1);
  }, 30_000);

  it("refuses an automatic continuation wake admitted after the Stop", async () => {
    // The contract is the whole issue, not just dependency wakes: continuation
    // and disposition-repair starts are automatic wakes too, so admission must
    // hold them until a person retries or resumes.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      requestedByActorType: "system",
      requestedByActorId: "issue_graph_liveness_backstop",
      payload: { issueId: fixture.blockedIssueId },
      contextSnapshot: { issueId: fixture.blockedIssueId, wakeReason: "issue_continuation_needed" },
    });

    expect(run).toBeNull();
    expect(await runsForIssue(fixture.companyId, fixture.blockedIssueId)).toHaveLength(1);
  }, 30_000);

  it("admits a real board Resume while the ready state is parked", async () => {
    // The update route resumes a stopped task with this exact automatic wake:
    // the user is the actor, but no manual wake or task Retry is involved, so
    // only the server-owned resume marker can let it start.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_status_changed",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      payload: { issueId: fixture.blockedIssueId, mutation: "update", resumeIntent: true, followUpRequested: true },
      contextSnapshot: {
        issueId: fixture.blockedIssueId,
        source: "issue.status_change",
        resumeIntent: true,
        followUpRequested: true,
      },
    });

    expect(run).not.toBeNull();
    // A Resume is a real start, not just a persisted row: the run reaches the
    // adapter and leaves `queued`.
    expect(await waitForCondition(async () => {
      const [row] = await db
        .select({ startedAt: heartbeatRuns.startedAt, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run!.id));
      return row?.startedAt != null && row.status !== "queued";
    })).toBe(true);
    expect(await waitUntilAdapterRuns(1)).toBe(true);
  }, 30_000);

  it("admits a board Resume carried by a comment wake", async () => {
    // A PATCH comment can overwrite a status-change wake, so the real Resume
    // also arrives as `issue_commented` with source `issue.comment`.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      payload: { issueId: fixture.blockedIssueId, resumeIntent: true, followUpRequested: true },
      contextSnapshot: {
        issueId: fixture.blockedIssueId,
        source: "issue.comment",
        resumeIntent: true,
        followUpRequested: true,
      },
    });

    expect(run).not.toBeNull();
  }, 30_000);

  it("keeps a plain user comment parked without an explicit Resume", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      payload: { issueId: fixture.blockedIssueId },
      contextSnapshot: { issueId: fixture.blockedIssueId, source: "issue.comment" },
    });

    expect(run).toBeNull();
  }, 30_000);

  it("does not admit an automatic wake that merely inherits a user actor", async () => {
    // Same route, same actor, but no resume marker: the blocker editor's actor
    // is not a person asking for this task again.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_status_changed",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      payload: { issueId: fixture.blockedIssueId, mutation: "update" },
      contextSnapshot: { issueId: fixture.blockedIssueId, source: "issue.status_change" },
    });

    expect(run).toBeNull();
  }, 30_000);

  it("admits an explicit board Retry while the ready state is parked", async () => {
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-12-01T01:06:50.000Z"),
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
        runId,
      }),
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      manualUserWake: true,
      source: "on_demand",
      triggerDetail: "manual",
      requestedByActorType: "user",
      requestedByActorId: fixture.ownerUserId,
      payload: { issueId: fixture.blockedIssueId },
      contextSnapshot: { issueId: fixture.blockedIssueId },
    });

    expect(run).not.toBeNull();
    expect(await waitForCondition(async () => {
      const [row] = await db
        .select({ startedAt: heartbeatRuns.startedAt, status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run!.id));
      return row?.startedAt != null && row.status !== "queued";
    })).toBe(true);
    expect(await waitUntilAdapterRuns(1)).toBe(true);
  }, 30_000);

  it("admits a real continuation run after a persisted controller-lease interruption", async () => {
    // A run the controller lost is not a person's Stop. Even with a stale user
    // attribution on it, admission must let the interruption recovery start a
    // real durable run, exactly once.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    const interruptedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: interruptedRunId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "failed",
      errorCode: "controller_lease_lost",
      runtimeMode: "legacy",
      startedAt: new Date("2026-12-01T00:50:00.000Z"),
      finishedAt: new Date("2026-12-01T00:51:00.000Z"),
      createdAt: new Date("2026-12-01T00:50:00.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId },
      resultJson: {
        cancelledByActorType: "user",
        cancellation: {
          source: "controller_lease",
          expected: false,
          initiator: { type: "system" },
          reason: "Legacy controller lease lost (renewal_rejected)",
          recordedAt: new Date("2026-12-01T00:51:00.000Z").toISOString(),
        },
      },
    });

    const run = await heartbeat.wakeup(fixture.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_continuation_needed",
      requestedByActorType: "system",
      requestedByActorId: "issue_graph_liveness_backstop",
      payload: { issueId: fixture.blockedIssueId, retryOfRunId: interruptedRunId },
      contextSnapshot: {
        issueId: fixture.blockedIssueId,
        wakeReason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        retryOfRunId: interruptedRunId,
      },
    });

    expect(run).not.toBeNull();
    expect(await waitForCondition(async () => {
      const runs = (await runsForIssue(fixture.companyId, fixture.blockedIssueId))
        .filter((row) => row.id !== interruptedRunId);
      return runs.length === 1 && runs[0]!.startedAt !== null;
    })).toBe(true);

    const fresh = (await runsForIssue(fixture.companyId, fixture.blockedIssueId))
      .filter((row) => row.id !== interruptedRunId);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.wakeupRequestId).toBeTruthy();
  }, 40_000);

  it("parks an accepted queued legacy Stop that never reached provider work", async () => {
    // The wake-queue release recognizes this shape without an execution
    // receipt: cancelled in legacy mode before the runtime was resolved, with
    // no start, process or PID. The park must accept the same evidence.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "cancelled",
      errorCode: "cancelled",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: null,
      startedAt: null,
      processStartedAt: null,
      processPid: null,
      processGroupId: null,
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      createdAt: new Date("2026-12-01T01:06:50.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId },
      resultJson: legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")),
    });
    // The writer persisted no execution receipt.
    await db.update(heartbeatRuns).set({
      resultJson: sql`${heartbeatRuns.resultJson} - 'executionCancellation' - 'startupCancellation'`,
    }).where(eq(heartbeatRuns.issueId, fixture.blockedIssueId));

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });

    expect(result.existingWakeSkipped).toBe(1);
    expect(result.healed).toBe(0);
    expect(await runsForIssue(fixture.companyId, fixture.blockedIssueId)).toHaveLength(1);
  }, 30_000);

  it("does not park a pending preparation that a person stopped", async () => {
    // A run that already resolved its runtime is past the queued Stop shape;
    // without an acknowledged execution receipt it is not accepted evidence.
    const fixture = await seedDependencyFixture();
    const heartbeat = heartbeatService(db);
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      issueId: fixture.blockedIssueId,
      scopeKind: "issue",
      status: "cancelled",
      errorCode: "cancelled",
      runtimeMode: "legacy",
      runtimeModeResolvedAt: new Date("2026-12-01T01:06:55.000Z"),
      startedAt: null,
      processStartedAt: null,
      processPid: null,
      processGroupId: null,
      finishedAt: new Date("2026-12-01T01:07:01.650Z"),
      createdAt: new Date("2026-12-01T01:06:50.000Z"),
      contextSnapshot: { issueId: fixture.blockedIssueId },
      resultJson: sql`${JSON.stringify(legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-12-01T01:07:01.650Z")))}::jsonb - 'executionCancellation' - 'startupCancellation'`,
    });

    const result = await heartbeat.reconcileResolvedDependencyWakes({ companyId: fixture.companyId });

    expect(result.existingWakeSkipped).toBe(0);
    expect(result.healed).toBe(1);
  }, 30_000);

  it("keeps the stop parked when the blocked cycle changes on its own", async () => {
    const fixture = await seedDependencyFixture();
    await seedStoppedDependencyWake({
      ...fixture,
      runtimeMode: "legacy",
      wakeReason: ISSUE_CHILDREN_COMPLETED_WAKE_REASON,
      wakeSource: "issue.children_completed",
      startedAt: new Date("2026-11-30T23:00:00.000Z"),
      finishedAt: new Date("2026-11-30T23:05:00.000Z"),
      resultJson: (runId) => ({
        ...legacyOperatorStopResultJson(fixture.ownerUserId, new Date("2026-11-30T23:05:00.000Z")),
        runId,
      }),
    });

    // An automatically stamped later blocked cycle is not a person asking for
    // the task again, so it must not silently unpark the Stop.
    const covered = await findExistingIssueBlockersResolvedWakeForReadyState(db, {
      companyId: fixture.companyId,
      dependentIssueId: fixture.blockedIssueId,
      blockerIssueIds: [fixture.blockerIssueId],
      blockedTransitionAt: new Date("2026-12-02T00:00:00.000Z"),
    });

    expect(covered).not.toBeNull();
  }, 30_000);
});
