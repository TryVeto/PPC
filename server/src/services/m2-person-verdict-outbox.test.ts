import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  deliverM2PersonVerdicts,
  personVerdicts,
  recordM2PersonVerdict,
  registerConfiguredM2PersonVerdictDeliveryWork,
  registerM2PersonVerdictDeliveryWork,
  type M2VerdictRun,
  type M2VerdictTarget,
  type M2PersonVerdictTransport,
} from "./m2-person-verdict-outbox.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";

// The whole point of this table is that a person's send-back survives anything
// between the click and Langfuse: the write commits before any network call,
// a lost acknowledgement retries the same score id, and no run or issue
// deletion can take the feedback with it.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(`Skipping person verdict outbox tests: ${support.reason ?? "unsupported environment"}`);
}

const DECIDED_AT = "2026-12-03T12:00:00.000Z";

describePostgres("M2 person verdict outbox", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-person-verdict-outbox-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, 60_000);

  afterEach(async () => {
    await db.delete(personVerdicts);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function makeCompany(label = "Verdict") {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const [row] = await db.insert(companies)
      .values({ name: `${label} ${suffix}`, issuePrefix: `V${suffix.slice(0, 3)}` })
      .returning({ id: companies.id });
    return row!.id;
  }

  async function makeIssue(companyId: string) {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
    const [row] = await db.insert(issues)
      .values({ companyId, title: `Verdict issue ${suffix}`, identifier: `PAP-${suffix}`, status: "in_review" })
      .returning({ id: issues.id, identifier: issues.identifier, status: issues.status, updatedAt: issues.updatedAt });
    return row!;
  }

  async function makeRun(companyId: string, boundIssueId?: string): Promise<M2VerdictRun & { issueId: string }> {
    const [agent] = await db.insert(agents)
      .values({ companyId, name: `Verdict agent ${randomUUID().slice(0, 8)}` })
      .returning({ id: agents.id });
    const [storedRun] = await db.insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        scopeKind: "issue",
        status: "succeeded",
        ...(boundIssueId ? { issueId: boundIssueId } : {}),
      })
      .returning({ id: heartbeatRuns.id, issueKey: heartbeatRuns.issueKey, runNumber: heartbeatRuns.runNumber });
    return {
      id: storedRun!.id,
      companyId,
      issueId: boundIssueId ?? randomUUID(),
      issueKey: storedRun!.issueKey ?? "PAP-41",
      runNumber: storedRun!.runNumber ?? 3,
      agentId: agent!.id,
    };
  }

  function makeTransport(options: {
    target?: M2VerdictTarget;
    onPost?: (run: M2VerdictRun, target: M2VerdictTarget) => Promise<void> | void;
  } = {}) {
    const resolved: M2VerdictTarget[] = [];
    const posted: Array<{ run: M2VerdictRun; target: M2VerdictTarget; decidedAt: string; note: string | undefined }> = [];
    const target = options.target ?? {
      traceId: `trace-${randomUUID()}`,
      scoreId: `score-${randomUUID()}`,
      environment: "production",
    };
    const transport: M2PersonVerdictTransport = {
      async resolveTarget() {
        resolved.push(target);
        return target;
      },
      async postScore(run, decision, _actorId, pinned) {
        posted.push({ run, target: pinned, decidedAt: decision.decidedAt, note: decision.note });
        await options.onPost?.(run, pinned);
        return {
          scoreId: pinned.scoreId,
          traceId: pinned.traceId,
          issueKey: run.issueKey,
          runNumber: run.runNumber,
        };
      },
    };
    return { transport, resolved, posted };
  }

  const decided = (note = "The escrow handoff was lost; call before Friday.") =>
    ({ value: "sent_back" as const, note, decidedAt: DECIDED_AT });

  type RegisteredTask = {
    run: (signal: AbortSignal) => Promise<unknown>;
    hasPending: () => Promise<boolean>;
    nextRunAt?: () => number | null;
  };

  function makeCoordinator() {
    const tasks: RegisteredTask[] = [];
    const coordinator = {
      register(_queue: string, task: RegisteredTask) {
        tasks.push(task);
        return { ready: Promise.resolve(), wake: () => {}, stop: async () => {} };
      },
    };
    return {
      tasks,
      coordinator: coordinator as unknown as Parameters<typeof registerM2PersonVerdictDeliveryWork>[1],
    };
  }

  it("wakes an idle registered worker after the committed verdict", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const { transport, posted } = makeTransport();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: error => errors.push(error),
    });
    try {
      await registerM2PersonVerdictDeliveryWork(db, coordinator, {
        companyId,
        transport,
        canRun: () => true,
      }).ready;
      expect(posted).toHaveLength(0);
      const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
      await vi.waitFor(async () => {
        const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
        expect(row?.deliveredAt).toBeInstanceOf(Date);
      }, { timeout: 5_000 });
      expect(posted).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  });

  // `next_attempt_at` defaults to the database clock; tests drive delivery from
  // a fixed instant, so move the row onto that clock explicitly.
  async function makeDue(verdictId: string, at = DECIDED_AT) {
    await db.update(personVerdicts)
      .set({ nextAttemptAt: new Date(at) })
      .where(eq(personVerdicts.id, verdictId));
  }

  it("persists the verdict and its note in one company-scoped row before any delivery", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const decision = decided();

    const receipt = await recordM2PersonVerdict(db, { run, decision, actorId: "user-1" });

    expect(receipt).toMatchObject({
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      deliveryStatus: "pending",
      scoreId: null,
      traceId: null,
    });
    expect(receipt.verdictId).toMatch(/^[0-9a-f]{64}$/);

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row).toMatchObject({
      companyId,
      runId: run.id,
      issueId: run.issueId,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      agentId: run.agentId,
      actorId: "user-1",
      value: "sent_back",
      note: decision.note,
      attempts: 0,
      leaseToken: null,
      leaseUntil: null,
      traceId: null,
      scoreId: null,
      deliveredAt: null,
    });
    expect(row!.decidedAt.toISOString()).toBe(DECIDED_AT);

    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "heartbeat.person_verdict"),
    ));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entityType: "heartbeat_run",
      entityId: run.id,
      runId: run.id,
      actorId: "user-1",
    });
    expect(JSON.stringify(audit[0]!.details)).not.toContain("escrow");
  });

  it("updates the issue's durable sent-back count once and marks its score due", async () => {
    const companyId = await makeCompany();
    const issue = await makeIssue(companyId);
    const run = await makeRun(companyId, issue.id);
    await db.update(issues).set({ scoreSyncCheckedAt: new Date() }).where(eq(issues.id, issue.id));

    const decision = decided();
    await recordM2PersonVerdict(db, { run, decision, actorId: "user-1" });
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    expect(row!.scoreSyncCheckedAt).toBeNull();
    expect(row!.status).toBe(issue.status);
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());

    // The same normalized submission is the same verdict, not a second count.
    await recordM2PersonVerdict(db, { run, decision, actorId: "user-1" });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    expect(row!.status).toBe(issue.status);
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());

    await recordM2PersonVerdict(db, {
      run,
      decision: { value: "accepted", decidedAt: "2026-12-03T12:05:00.000Z" },
      actorId: "user-1",
    });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    expect(row!.status).toBe(issue.status);
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());
  });

  it("resolves a repeated submission to the same row, audit entry, and normalized instant", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);

    const first = await recordM2PersonVerdict(db, {
      run,
      decision: { value: "accepted", decidedAt: "2026-12-03T12:00:00Z" },
      actorId: "user-1",
    });
    const second = await recordM2PersonVerdict(db, {
      run,
      decision: { value: "accepted", decidedAt: "2026-12-03T12:00:00.000Z" },
      actorId: "user-1",
    });

    expect(second.verdictId).toBe(first.verdictId);
    expect(await db.select().from(personVerdicts)).toHaveLength(1);
    const audit = await db.select().from(activityLog).where(eq(activityLog.action, "heartbeat.person_verdict"));
    expect(audit).toHaveLength(1);
  });

  it("lets only one worker claim a due verdict under the 60s lease", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const { transport } = makeTransport({ onPost: async () => { entered(); await gate; } });

    const now = () => new Date(DECIDED_AT);
    const first = deliverM2PersonVerdicts(db, { companyId, transport, now });
    await started;

    const second = await deliverM2PersonVerdicts(db, { companyId, transport, now });
    expect(second).toMatchObject({ claimed: 0, delivered: 0 });

    release();
    expect(await first).toMatchObject({ claimed: 1, delivered: 1, retrying: 0 });

    const [row] = await db.select().from(personVerdicts);
    expect(row!.deliveredAt).not.toBeNull();
    expect(row!.leaseToken).toBeNull();
    expect(row!.leaseUntil).toBeNull();
  });

  it("refuses to write delivery state from a stale lease token", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);

    const { transport } = makeTransport({
      onPost: async () => {
        // The lease expired and a second worker took the row while the POST ran.
        await db.execute(sql`
          update person_verdicts
          set lease_token = ${randomUUID()}, lease_until = ${new Date(Date.now() + 60_000)}
          where id = ${receipt.verdictId}`);
      },
    });

    const summary = await deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date(DECIDED_AT),
    });

    expect(summary).toMatchObject({ claimed: 1, delivered: 0 });
    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.deliveredAt).toBeNull();
    expect(row!.scoreId).not.toBeNull();
  });

  it("schedules capped exponential backoff and never claims before it is due", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);

    const { transport } = makeTransport({ onPost: () => { throw new Error("langfuse down"); } });
    const at = (iso: string) => () => new Date(iso);

    expect(await deliverM2PersonVerdicts(db, { companyId, transport, now: at("2026-12-03T12:00:00.000Z") }))
      .toMatchObject({ claimed: 1, delivered: 0, retrying: 1 });

    let [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.attempts).toBe(1);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-03T12:00:05.000Z");
    expect(row!.leaseToken).toBeNull();

    expect(await deliverM2PersonVerdicts(db, { companyId, transport, now: at("2026-12-03T12:00:04.999Z") }))
      .toMatchObject({ claimed: 0 });

    await deliverM2PersonVerdicts(db, { companyId, transport, now: at("2026-12-03T12:00:05.000Z") });
    [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.attempts).toBe(2);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-03T12:00:15.000Z");
  });

  it("reuses the pinned score after the provider accepted but the acknowledgement was lost", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);

    const accepted: string[] = [];
    let attempts = 0;
    const { transport } = makeTransport({
      onPost: (_run, target) => {
        attempts += 1;
        accepted.push(target.scoreId);
        if (attempts === 1) throw new Error("connection reset after the write");
      },
    });

    const first = await deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date("2026-12-03T12:00:00.000Z"),
    });
    expect(first).toMatchObject({ claimed: 1, delivered: 0 });
    const [pinned] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(pinned!.scoreId).not.toBeNull();
    expect(pinned!.deliveredAt).toBeNull();

    const recoveredAt = "2026-12-03T12:00:05.000Z";
    const second = await deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date(recoveredAt),
    });
    expect(second).toMatchObject({ claimed: 1, delivered: 1 });
    expect(accepted).toHaveLength(2);
    expect(new Set(accepted).size).toBe(1);

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.deliveredAt?.toISOString()).toBe(recoveredAt);
    expect(row!.note).toBe(decided().note);
  });

  it("pins the trace before the first post and never re-resolves it", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);

    const { transport, resolved, posted } = makeTransport({
      target: { traceId: "trace-pinned", scoreId: "score-pinned", environment: "production" },
      onPost: (_run, target) => {
        if (target.traceId !== "trace-pinned") throw new Error("wrong pin");
        if (posted.length === 1) throw new Error("down");
      },
    });

    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date("2026-12-03T12:00:00.000Z") });
    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date("2026-12-03T12:00:05.000Z") });

    expect(resolved).toHaveLength(1);
    expect(posted.map(entry => entry.target)).toEqual([
      { traceId: "trace-pinned", scoreId: "score-pinned", environment: "production" },
      { traceId: "trace-pinned", scoreId: "score-pinned", environment: "production" },
    ]);
    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row).toMatchObject({ traceId: "trace-pinned", scoreId: "score-pinned", traceEnvironment: "production" });
    expect(row!.deliveredAt).not.toBeNull();
  });

  it("keeps verdicts inside their company and survives the run and issue disappearing", async () => {
    const mine = await makeCompany("Mine");
    const other = await makeCompany("Other");
    const run = await makeRun(mine);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });

    const { transport } = makeTransport();
    expect(await deliverM2PersonVerdicts(db, { companyId: other, transport, now: () => new Date(DECIDED_AT) }))
      .toMatchObject({ claimed: 0 });

    const foreignKeys = await db.execute(sql`
      select kcu.column_name
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu
        on kcu.constraint_name = tc.constraint_name and kcu.table_name = tc.table_name
      where tc.table_name = 'person_verdicts' and tc.constraint_type = 'FOREIGN KEY'
    `) as unknown as Array<{ column_name: string }>;
    expect(foreignKeys.map(row => row.column_name)).toEqual(["company_id"]);

    await db.delete(activityLog).where(eq(activityLog.companyId, other));
    await db.delete(companies).where(eq(companies.id, other));
    expect(await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId))).toHaveLength(1);

    await db.delete(personVerdicts).where(eq(personVerdicts.companyId, mine));
    await db.delete(activityLog).where(eq(activityLog.companyId, mine));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, mine));
    await db.delete(agents).where(eq(agents.companyId, mine));
    await db.delete(companies).where(eq(companies.id, mine));
    expect(await db.select().from(personVerdicts)).toHaveLength(0);
  });

  it("keeps a verdict when only its run is deleted", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });

    // The audit row references the run, so clear it first; the verdict itself
    // has no run foreign key and must survive.
    await db.delete(activityLog).where(eq(activityLog.runId, run.id));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.note).toBe(decided().note);
    expect(row!.runId).toBe(run.id);
  });

  it("gives a different note its own verdict row", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const decision = decided("Original note");
    const receipt = await recordM2PersonVerdict(db, { run, decision, actorId: "user-1" });
    await makeDue(receipt.verdictId);

    const { transport } = makeTransport();
    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date(DECIDED_AT) });

    const again = await recordM2PersonVerdict(db, { run, decision: { ...decision, note: "Different note" }, actorId: "user-1" });
    expect(again.verdictId).not.toBe(receipt.verdictId);
    expect(again.deliveryStatus).toBe("pending");
  });

  it("leases each verdict just before its own delivery, not the whole batch up front", async () => {
    const companyId = await makeCompany();
    const firstRun = await makeRun(companyId);
    const secondRun = await makeRun(companyId);
    const first = await recordM2PersonVerdict(db, { run: firstRun, decision: decided("first"), actorId: "user-1" });
    const second = await recordM2PersonVerdict(db, { run: secondRun, decision: decided("second"), actorId: "user-1" });
    await makeDue(first.verdictId);
    await makeDue(second.verdictId);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0;
    const { transport } = makeTransport({
      onPost: async () => {
        calls += 1;
        if (calls === 1) { entered(); await gate; }
      },
    });

    const running = deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date(DECIDED_AT) });
    await started;

    // Only the row being delivered holds a lease; the next row stays free for
    // another worker until its own turn comes.
    const during = await db.select().from(personVerdicts);
    expect(during.filter(row => row.leaseToken !== null)).toHaveLength(1);

    release();
    expect(await running).toMatchObject({ claimed: 2, delivered: 2 });
    const after = await db.select().from(personVerdicts);
    expect(after.every(row => row.deliveredAt !== null && row.leaseToken === null)).toBe(true);
  });

  it("will not post a pinned verdict after another worker takes its expired lease", async () => {
    const companyId = await makeCompany();
    const firstRun = await makeRun(companyId);
    const secondRun = await makeRun(companyId);
    const first = await recordM2PersonVerdict(db, { run: firstRun, decision: decided("first"), actorId: "user-1" });
    const second = await recordM2PersonVerdict(db, { run: secondRun, decision: decided("second"), actorId: "user-1" });
    await makeDue(first.verdictId, DECIDED_AT);
    await makeDue(second.verdictId, "2026-12-03T12:00:00.001Z");
    await db.update(personVerdicts).set({ traceId: "trace-a", scoreId: "score-a" }).where(eq(personVerdicts.id, first.verdictId));
    await db.update(personVerdicts).set({ traceId: "trace-b", scoreId: "score-b" }).where(eq(personVerdicts.id, second.verdictId));

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0;
    const { transport, posted } = makeTransport({
      onPost: async () => {
        calls += 1;
        if (calls === 1) {
          entered();
          await gate;
        }
      },
    });

    const running = deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date("2026-12-03T12:00:00.001Z"),
    });
    await started;

    // Another worker won the second row after its lease expired mid-batch.
    await db.update(personVerdicts).set({
      leaseToken: randomUUID(),
      leaseUntil: new Date("2026-12-03T12:01:00.000Z"),
    }).where(eq(personVerdicts.id, second.verdictId));

    release();
    const summary = await running;

    expect(summary).toMatchObject({ claimed: 1, delivered: 1 });
    expect(posted.map(entry => entry.target.scoreId)).toEqual(["score-a"]);
    const [secondRow] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, second.verdictId));
    expect(secondRow!.deliveredAt).toBeNull();
  });

  it("schedules backoff from the failure time, not from the batch start", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    const start = new Date("2026-12-03T12:00:00.000Z");
    await makeDue(receipt.verdictId, start.toISOString());

    let clock = new Date(start);
    const { transport } = makeTransport({
      onPost: () => {
        clock = new Date(start.getTime() + 120_000);
        throw new Error("slow failure");
      },
    });

    const summary = await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date(clock) });
    expect(summary).toMatchObject({ claimed: 1, delivered: 0 });

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.attempts).toBe(1);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-03T12:02:05.000Z");
  });

  it("does not pin or post when the lease expired during target lookup", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId);
    let clock = new Date(DECIDED_AT);
    const { transport, posted } = makeTransport();
    const resolveTarget = transport.resolveTarget;
    transport.resolveTarget = async (...args) => {
      clock = new Date(clock.getTime() + 60_000);
      return resolveTarget(...args);
    };
    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => clock });
    expect(posted).toHaveLength(0);
    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row).toMatchObject({ traceId: null, deliveredAt: null });
  });

  it("records the acceptance time, not the batch start, on success", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    const start = new Date("2026-12-03T12:00:00.000Z");
    await makeDue(receipt.verdictId, start.toISOString());

    let clock = new Date(start);
    const { transport } = makeTransport({
      onPost: async () => {
        clock = new Date(start.getTime() + 120_000);
      },
    });

    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date(clock) });

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.deliveredAt?.toISOString()).toBe("2026-12-03T12:02:00.000Z");
  });

  it("never retries the same verdict twice in one invocation, even after a slow failure", async () => {
    const companyId = await makeCompany();
    const slowRun = await makeRun(companyId);
    const otherRun = await makeRun(companyId);
    const slow = await recordM2PersonVerdict(db, { run: slowRun, decision: decided("slow"), actorId: "user-1" });
    const other = await recordM2PersonVerdict(db, { run: otherRun, decision: decided("other"), actorId: "user-1" });
    await makeDue(slow.verdictId, DECIDED_AT);
    await makeDue(other.verdictId, "2026-12-03T12:00:00.001Z");

    const start = new Date("2026-12-03T12:00:00.001Z");
    let clock = new Date(start);
    const { transport, posted } = makeTransport({
      onPost: (run) => {
        if (run.id === slowRun.id) {
          // Longer than the 5s backoff: a re-selecting loop would pick it again.
          clock = new Date(start.getTime() + 30_000);
          throw new Error("slow failure");
        }
      },
    });

    await deliverM2PersonVerdicts(db, { companyId, transport, now: () => new Date(clock) });

    expect(posted.filter(entry => entry.run.id === slowRun.id)).toHaveLength(1);
    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, slow.verdictId));
    expect(row!.attempts).toBe(1);
  });

  it("stands down on invalid deployment settings without registering a worker", () => {
    const { tasks, coordinator } = makeCoordinator();
    const valid = {
      PAPERCLIP_M2_LANGFUSE_COMPANY_ID: randomUUID(),
      PAPERCLIP_M2_LANGFUSE_URL: "https://langfuse.example.test",
      PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
      PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
    } satisfies NodeJS.ProcessEnv;
    const invalid = [
      { PAPERCLIP_M2_LANGFUSE_COMPANY_ID: valid.PAPERCLIP_M2_LANGFUSE_COMPANY_ID },
      { ...valid, PAPERCLIP_M2_LANGFUSE_COMPANY_ID: "company-1" },
      { ...valid, PAPERCLIP_M2_LANGFUSE_URL: "not a url" },
      { ...valid, PAPERCLIP_M2_LANGFUSE_URL: "http://langfuse.example.test" },
      { ...valid, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" },
    ] satisfies NodeJS.ProcessEnv[];

    for (const env of invalid) {
      expect(registerConfiguredM2PersonVerdictDeliveryWork(db, coordinator, {
        canRun: () => true,
        env,
      })).toBeNull();
    }
    expect(tasks).toHaveLength(0);

    // The same settings, only complete, do register — construction never fetches.
    expect(registerConfiguredM2PersonVerdictDeliveryWork(db, coordinator, {
      canRun: () => true,
      env: valid,
    })).not.toBeNull();
    expect(tasks).toHaveLength(1);
  });

  it("wakes from the empty fallback, a retry deadline, or another worker's lease", async () => {
    const companyId = await makeCompany();
    const base = new Date(DECIDED_AT).getTime();
    const { tasks, coordinator } = makeCoordinator();
    registerM2PersonVerdictDeliveryWork(db, coordinator, {
      companyId,
      transport: makeTransport().transport,
      canRun: () => true,
      now: () => new Date(base),
    });
    const task = tasks[0]!;

    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 60_000);

    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId, new Date(base + 5_000).toISOString());
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 5_000);

    await db.update(personVerdicts).set({
      nextAttemptAt: new Date(base - 1_000),
      leaseToken: randomUUID(),
      leaseUntil: new Date(base + 30_000),
    }).where(eq(personVerdicts.id, receipt.verdictId));
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 30_000);

    await db.update(personVerdicts).set({
      leaseUntil: new Date(base - 1_000),
    }).where(eq(personVerdicts.id, receipt.verdictId));
    expect(await task.hasPending()).toBe(true);
    expect(task.nextRunAt?.()).toBe(base - 1_000);
  });

  it("does not claim or retry while draining, including between attempts", async () => {
    const companyId = await makeCompany();
    const firstRun = await makeRun(companyId);
    const secondRun = await makeRun(companyId);
    const first = await recordM2PersonVerdict(db, { run: firstRun, decision: decided("first"), actorId: "user-1" });
    const second = await recordM2PersonVerdict(db, { run: secondRun, decision: decided("second"), actorId: "user-1" });
    await makeDue(first.verdictId, DECIDED_AT);
    await makeDue(second.verdictId, "2026-12-03T12:00:00.001Z");

    const base = new Date("2026-12-03T12:00:00.001Z").getTime();
    const { tasks, coordinator } = makeCoordinator();
    const idleTransport = makeTransport();
    registerM2PersonVerdictDeliveryWork(db, coordinator, {
      companyId,
      transport: idleTransport.transport,
      canRun: () => false,
      now: () => new Date(base),
    });
    const task = tasks[0]!;
    await task.run(new AbortController().signal);
    expect(idleTransport.posted).toHaveLength(0);
    const untouched = await db.select().from(personVerdicts);
    expect(untouched.every(row => row.attempts === 0 && row.leaseToken === null)).toBe(true);
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 5_000);

    // Drain starting mid-batch stops the next claim, not just the sweep.
    let allowed = true;
    const { transport, posted } = makeTransport({ onPost: () => { allowed = false; } });
    const summary = await deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date(base),
      canStartAttempt: () => allowed,
    });
    expect(summary).toMatchObject({ claimed: 1, delivered: 1 });
    expect(posted).toHaveLength(1);
    const [waiting] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, second.verdictId));
    expect(waiting!.attempts).toBe(0);
    expect(waiting!.leaseToken).toBeNull();
  });

  it("caps retry backoff at one hour", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2PersonVerdict(db, { run, decision: decided(), actorId: "user-1" });
    await makeDue(receipt.verdictId, DECIDED_AT);
    await db.update(personVerdicts).set({ attempts: 10 }).where(eq(personVerdicts.id, receipt.verdictId));

    const { transport } = makeTransport({ onPost: () => { throw new Error("down"); } });
    await deliverM2PersonVerdicts(db, {
      companyId,
      transport,
      now: () => new Date(DECIDED_AT),
    });

    const [row] = await db.select().from(personVerdicts).where(eq(personVerdicts.id, receipt.verdictId));
    expect(row!.attempts).toBe(11);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-03T13:00:00.000Z");
  });
});
