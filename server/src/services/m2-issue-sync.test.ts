import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, personVerdicts, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  hasDueM2IssueSync,
  registerConfiguredM2IssueSyncWork,
  registerM2IssueSyncWork,
  repairM2SentBackCounts,
  syncM2IssueScores,
  type M2IssueSyncWorkerOptions,
} from "./m2-issue-sync.js";
import type { M2IssueScoreReader } from "./m2-langfuse-issue-score.js";
import { recordM2PersonVerdict } from "./m2-person-verdict-outbox.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(`Skipping issue score sync tests: ${support.reason ?? "unsupported environment"}`);
}

const validEnv = (companyId: string) => ({
  PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
  PAPERCLIP_M2_LANGFUSE_URL: "https://langfuse.example.test",
  PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
  PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
}) satisfies NodeJS.ProcessEnv;

describePostgres("M2 issue score sync", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-score-sync-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, 60_000);

  afterEach(async () => {
    // Disposable triggers stage a mid-sweep privacy transition and a publish
    // fault. `cascade` removes their trigger with the function.
    await db.execute(sql`drop function if exists m2_test_claim_privacy() cascade`);
    await db.execute(sql`drop function if exists m2_test_publish_failure() cascade`);
    await db.delete(personVerdicts);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function makeCompany(label = "Score") {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const [row] = await db.insert(companies)
      .values({ name: `${label} ${suffix}`, issuePrefix: `S${suffix.slice(0, 3)}` })
      .returning({ id: companies.id });
    return row!.id;
  }

  async function makeAgent(companyId: string) {
    const [row] = await db.insert(agents)
      .values({ companyId, name: `Score agent ${randomUUID().slice(0, 8)}` })
      .returning({ id: agents.id });
    return row!.id;
  }

  async function makeIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
    const [row] = await db.insert(issues).values({
      companyId,
      title: `Score issue ${suffix}`,
      identifier: `ORG-${suffix}`,
      status: "in_review",
      ...overrides,
    }).returning();
    return row!;
  }

  async function makeRun(companyId: string, agentId: string, issueId: string, status = "succeeded") {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status,
    }).returning({ id: heartbeatRuns.id, runNumber: heartbeatRuns.runNumber, issueKey: heartbeatRuns.issueKey });
    return row!;
  }

  function runFor(companyId: string, agentId: string, issueId: string, issued: {
    id: string; runNumber: number | null; issueKey: string | null;
  }) {
    return {
      id: issued.id,
      companyId,
      issueId,
      issueKey: issued.issueKey!,
      runNumber: issued.runNumber!,
      agentId,
    };
  }

  function fixedNow(iso = "2026-12-04T12:00:00.000Z") {
    return () => new Date(iso);
  }

  function reader(value: Awaited<ReturnType<M2IssueScoreReader["readScore"]>> | (() => never)) {
    return { readScore: vi.fn(async () => {
      if (typeof value === "function") return (value as () => never)();
      return value;
    }) } satisfies M2IssueScoreReader;
  }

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
    return { tasks, coordinator: coordinator as unknown as Parameters<typeof registerM2IssueSyncWork>[1] };
  }

  it("scores the latest finished run even when no person has reviewed it", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary).toMatchObject({ candidates: 1, refreshed: 1, unscored: 0, failed: 0 });
    expect(scoreReader.readScore).toHaveBeenCalledWith(runFor(company, agent, issue.id, run));
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBe(8);
    expect(row!.scoreAsOf?.toISOString()).toBe("2026-12-04T11:30:00.000Z");
    expect(row!.scoreSyncedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
  });

  it("does not let a newer queued run mask the last finished run", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const first = await makeRun(company, agent, issue.id, "succeeded");
    const active = await makeRun(company, agent, issue.id, "queued");

    const scoreReader = reader({ score: 4, scoreAsOf: new Date("2026-12-04T10:00:00.000Z") });
    await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(scoreReader.readScore).toHaveBeenCalledWith(runFor(company, agent, issue.id, first));
    expect(scoreReader.readScore).not.toHaveBeenCalledWith(runFor(company, agent, issue.id, active));
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBe(4);
  });

  it("picks the latest finished run by ordinal, not by the newest verdict", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const older = await makeRun(company, agent, issue.id, "succeeded");
    const latest = await makeRun(company, agent, issue.id, "succeeded");

    // A verdict on the older run was decided later. It must not move score
    // selection, which is the run, not the person's review order.
    await db.insert(personVerdicts).values({
      id: randomUUID(),
      companyId: company,
      runId: older.id,
      issueId: issue.id,
      issueKey: issue.identifier!,
      runNumber: older.runNumber!,
      agentId: agent,
      actorId: "user-1",
      value: "sent_back",
      decidedAt: new Date("2026-12-04T13:00:00.000Z"),
    });

    const scoreReader = reader({ score: 9, scoreAsOf: new Date("2026-12-04T11:00:00.000Z") });
    await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(scoreReader.readScore).toHaveBeenCalledWith(runFor(company, agent, issue.id, latest));
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBe(9);
  });

  it("keeps the cached score through an outage and through a missing score", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const cached = {
      score: 6,
      scoreAsOf: new Date("2026-12-03T09:00:00.000Z"),
      scoreSyncedAt: new Date("2026-12-03T09:05:00.000Z"),
    };
    await db.update(issues).set(cached).where(eq(issues.id, issue.id));

    const offline = reader(() => { throw new Error("langfuse down"); });
    const failed = await syncM2IssueScores(db, { companyId: company, reader: offline, now: fixedNow(), limit: 10 });
    expect(failed).toMatchObject({ candidates: 1, failed: 1, refreshed: 0 });
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({
      score: cached.score,
      scoreAsOf: cached.scoreAsOf,
      scoreSyncedAt: cached.scoreSyncedAt,
    });

    // The failure only moved the internal throttle; make the issue due again
    // and prove a missing score also leaves the cached value alone.
    await db.update(issues).set({ scoreSyncCheckedAt: null }).where(eq(issues.id, issue.id));
    const missing = await syncM2IssueScores(db, {
      companyId: company,
      reader: reader(null),
      now: fixedNow("2026-12-04T12:01:00.000Z"),
      limit: 10,
    });
    expect(missing).toMatchObject({ candidates: 1, unscored: 1 });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({
      score: cached.score,
      scoreAsOf: cached.scoreAsOf,
      scoreSyncedAt: cached.scoreSyncedAt,
    });
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());
  });

  it("retries a healthy no-trace run on the normal window and publishes once its trace is indexed", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    const cached = {
      score: 6,
      scoreAsOf: new Date("2026-12-03T09:00:00.000Z"),
      scoreSyncedAt: new Date("2026-12-03T09:05:00.000Z"),
    };
    await db.update(issues).set(cached).where(eq(issues.id, issue.id));

    // The run has finished but Langfuse has not indexed its trace. That is a
    // missing score, not an outage: the cache is untouched and no cool-down
    // arms, so the next attempt follows the normal window.
    const indexing = reader(null);
    const miss = await syncM2IssueScores(db, { companyId: company, reader: indexing, now: fixedNow(), limit: 10 });
    expect(miss).toMatchObject({ candidates: 1, unscored: 1, refreshed: 0, failed: 0 });
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject(cached);
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());

    // A missing score waits the full five-minute window. A minute later there is
    // nothing to do, so indexing cannot turn into a retry loop.
    expect(await hasDueM2IssueSync(db, company, new Date("2026-12-04T12:01:00.000Z"))).toBe(false);
    expect(await syncM2IssueScores(db, {
      companyId: company,
      reader: indexing,
      now: fixedNow("2026-12-04T12:04:59.000Z"),
      limit: 10,
    })).toMatchObject({ candidates: 0 });
    expect(indexing.readScore).toHaveBeenCalledTimes(1);

    // The window reopens and the now-indexed score publishes.
    const indexed = reader({ score: 9, scoreAsOf: new Date("2026-12-04T12:03:00.000Z") });
    expect(await syncM2IssueScores(db, {
      companyId: company,
      reader: indexed,
      now: fixedNow("2026-12-04T12:05:00.000Z"),
      limit: 10,
    })).toMatchObject({ candidates: 1, refreshed: 1 });
    expect(indexed.readScore).toHaveBeenCalledWith(runFor(company, agent, issue.id, run));
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row).toMatchObject({
      score: 9,
      scoreAsOf: new Date("2026-12-04T12:03:00.000Z"),
      scoreSyncedAt: new Date("2026-12-04T12:05:00.000Z"),
    });
  });

  it("makes a failed refresh due 60 seconds after the failure, not after a full window", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const base = fixedNow();

    const offline = reader(() => { throw new Error("langfuse down"); });
    await syncM2IssueScores(db, { companyId: company, reader: offline, now: base, limit: 10 });
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T11:56:00.000Z");

    const recovering = reader({ score: 5, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    expect(await syncM2IssueScores(db, {
      companyId: company,
      reader: recovering,
      now: fixedNow("2026-12-04T12:00:59.000Z"),
      limit: 10,
    })).toMatchObject({ candidates: 0 });
    expect(await syncM2IssueScores(db, {
      companyId: company,
      reader: recovering,
      now: fixedNow("2026-12-04T12:01:00.000Z"),
      limit: 10,
    })).toMatchObject({ candidates: 1, refreshed: 1 });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBe(5);
  });

  it("lets only one concurrent worker claim and publish an issue", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const scoreReader: M2IssueScoreReader = {
      readScore: vi.fn(async () => {
        entered();
        await gate;
        return { score: 5, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") };
      }),
    };

    const first = syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });
    await started;
    const second = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });
    expect(second).toMatchObject({ candidates: 0 });
    release();
    expect(await first).toMatchObject({ candidates: 1, refreshed: 1 });
    expect(scoreReader.readScore).toHaveBeenCalledTimes(1);
  });

  it("does not rewrite an unchanged score or its accepted timestamp on a normal probe", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const asOf = new Date("2026-12-04T11:30:00.000Z");
    const syncedAt = new Date("2026-12-04T11:31:00.000Z");
    await db.update(issues).set({
      score: 7.5,
      scoreAsOf: asOf,
      scoreSyncedAt: syncedAt,
      scoreSyncCheckedAt: null,
    }).where(eq(issues.id, issue.id));

    const summary = await syncM2IssueScores(db, {
      companyId: company,
      reader: reader({ score: 7.5, scoreAsOf: asOf }),
      now: fixedNow(),
      limit: 10,
    });
    expect(summary).toMatchObject({ refreshed: 0, unchanged: 1 });

    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.scoreSyncedAt).toEqual(syncedAt);
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
  });

  it("does not publish an older run's score once a newer terminal run exists", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);

    const scoreReader: M2IssueScoreReader = {
      readScore: vi.fn(async () => {
        await makeRun(company, agent, issue.id);
        return { score: 3, scoreAsOf: new Date("2026-12-04T09:00:00.000Z") };
      }),
    };
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary).toMatchObject({ refreshed: 0, raced: 1 });
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
  });

  it("does not publish a score after the issue turns private mid-read", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);

    const scoreReader: M2IssueScoreReader = {
      readScore: vi.fn(async () => {
        await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, issue.id));
        return { score: 5, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") };
      }),
    };
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary).toMatchObject({ refreshed: 0, raced: 1 });
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBeNull();
  });

  it("skips the provider when a privacy transition lands with the claim", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);

    // A transition that commits with the claim itself: the row is still open
    // when the claim's WHERE is evaluated, and private by the time that
    // statement returns. The post-claim lookup must see the new state.
    await db.execute(sql`create function m2_test_claim_privacy() returns trigger language plpgsql as $$
      begin
        new.visibility := 'private';
        return new;
      end
    $$`);
    await db.execute(sql`create trigger m2_test_claim_privacy before update on issues
      for each row
      when (new.score_sync_checked_at is distinct from old.score_sync_checked_at
        and new.score is not distinct from old.score
        and new.score_sync_checked_at is not null)
      execute function m2_test_claim_privacy()`);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    // The claim was taken, but the run was never handed to the provider.
    expect(summary).toMatchObject({ candidates: 1, unscored: 1, refreshed: 0, failed: 0 });
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.visibility).toBe("private");
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");
  });

  it("never sends a private or personal issue to Langfuse", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const personal = await makeIssue(company, { scope: "agent" });
    const privateBoard = await makeIssue(company, { visibility: "private" });
    await makeRun(company, agent, personal.id);
    await makeRun(company, agent, privateBoard.id);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary.candidates).toBe(0);
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    for (const issue of [personal, privateBoard]) {
      const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
      expect(row!.score).toBeNull();
      expect(row!.scoreSyncCheckedAt).toBeNull();
    }
  });

  it("excludes an open board issue inside a private project", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const [project] = await db.insert(projects).values({
      companyId: company,
      name: `Private project ${randomUUID().slice(0, 8)}`,
      visibility: "private",
    }).returning({ id: projects.id });
    const issue = await makeIssue(company, { projectId: project!.id });
    await makeRun(company, agent, issue.id);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary.candidates).toBe(0);
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt).toBeNull();
  });

  it("keeps an otherwise-open board issue ineligible while it records any privacy edge", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    // The root is open and scoreable. The children are identical on every
    // other axis and differ only by a recorded edge to that open root, so the
    // edge alone is what keeps them off the wire until ancestry-aware
    // exporting is separately qualified.
    const root = await makeIssue(company);
    const parented = await makeIssue(company, { privacyParentIssueId: root.id });
    const rooted = await makeIssue(company, { privacyRootIssueId: root.id });
    const rootRun = await makeRun(company, agent, root.id);
    const parentedRun = await makeRun(company, agent, parented.id);
    const rootedRun = await makeRun(company, agent, rooted.id);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary).toMatchObject({ candidates: 1, refreshed: 1 });
    expect(scoreReader.readScore).toHaveBeenCalledTimes(1);
    expect(scoreReader.readScore).toHaveBeenCalledWith(runFor(company, agent, root.id, rootRun));
    expect(scoreReader.readScore).not.toHaveBeenCalledWith(runFor(company, agent, parented.id, parentedRun));
    expect(scoreReader.readScore).not.toHaveBeenCalledWith(runFor(company, agent, rooted.id, rootedRun));
    for (const blocked of [parented, rooted]) {
      const [row] = await db.select().from(issues).where(eq(issues.id, blocked.id));
      expect(row!.score).toBeNull();
      expect(row!.scoreSyncCheckedAt).toBeNull();
    }
  });

  it("never reads another company's issue", async () => {
    const mine = await makeCompany("Mine");
    const other = await makeCompany("Other");
    const otherAgent = await makeAgent(other);
    const otherIssue = await makeIssue(other);
    await makeRun(other, otherAgent, otherIssue.id);

    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const summary = await syncM2IssueScores(db, { companyId: mine, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary.candidates).toBe(0);
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    const [row] = await db.select().from(issues).where(eq(issues.id, otherIssue.id));
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt).toBeNull();
  });

  it("does not claim an issue that has no finished numbered run", async () => {
    const company = await makeCompany();
    const issue = await makeIssue(company);
    const scoreReader = reader({ score: 5, scoreAsOf: new Date() });

    const summary = await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 });

    expect(summary.candidates).toBe(0);
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.scoreSyncCheckedAt).toBeNull();
    expect(row!.updatedAt.getTime()).toBe(issue.updatedAt.getTime());
  });

  it("claims an issue once per throttle window", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const scoreReader = reader({ score: 5, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });

    expect(await syncM2IssueScores(db, { companyId: company, reader: scoreReader, now: fixedNow(), limit: 10 }))
      .toMatchObject({ candidates: 1, refreshed: 1 });
    expect(await syncM2IssueScores(db, {
      companyId: company,
      reader: scoreReader,
      now: fixedNow("2026-12-04T12:01:00.000Z"),
      limit: 10,
    })).toMatchObject({ candidates: 0 });
    expect(scoreReader.readScore).toHaveBeenCalledTimes(1);
  });

  it("increments the durable sent-back count once on a new verdict and marks the score due", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    await db.update(issues).set({ scoreSyncCheckedAt: new Date() }).where(eq(issues.id, issue.id));
    const runInput = runFor(company, agent, issue.id, run);

    const decision = { value: "sent_back" as const, note: "Fix the handoff", decidedAt: "2026-12-04T12:00:00.000Z" };
    await recordM2PersonVerdict(db, { run: runInput, decision, actorId: "user-1" });
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    expect(row!.scoreSyncCheckedAt).toBeNull();
    const updatedAt = row!.updatedAt;

    // An identical retry resolves to the existing verdict and changes nothing.
    await recordM2PersonVerdict(db, { run: runInput, decision, actorId: "user-1" });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);

    await recordM2PersonVerdict(db, {
      run: runInput,
      decision: { value: "accepted", decidedAt: "2026-12-04T12:05:00.000Z" },
      actorId: "user-1",
    });
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    expect(row!.updatedAt.getTime()).toBe(updatedAt.getTime());
  });

  it("repairs a stale historical count locally even during a Langfuse outage", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    const runInput = runFor(company, agent, issue.id, run);
    for (const note of ["first", "second"]) {
      await db.insert(personVerdicts).values({
        id: randomUUID(),
        companyId: company,
        runId: runInput.id,
        issueId: issue.id,
        issueKey: runInput.issueKey,
        runNumber: runInput.runNumber,
        agentId: agent,
        actorId: "user-1",
        value: "sent_back",
        note,
        decidedAt: new Date("2026-12-04T10:00:00.000Z"),
      });
    }

    const offline = reader(() => { throw new Error("langfuse down"); });
    const first = await syncM2IssueScores(db, { companyId: company, reader: offline, now: fixedNow(), limit: 10 });
    expect(first.sentBackRepaired).toBe(1);
    let [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(2);

    // Nothing changed: a second sweep performs no count write and does not call
    // the provider for the same throttled issue.
    await db.update(issues).set({ scoreSyncCheckedAt: new Date("2026-12-04T13:00:00.000Z") }).where(eq(issues.id, issue.id));
    const second = await syncM2IssueScores(db, { companyId: company, reader: offline, now: fixedNow(), limit: 10 });
    expect(second.sentBackRepaired).toBe(0);
    expect(offline.readScore).toHaveBeenCalledTimes(1);
    [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(2);
  });

  it("repairs a sent-back verdict written during the cool-down without a provider read", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    const base = new Date("2026-12-04T12:00:00.000Z").getTime();
    let clock = base;
    const providerDown = reader(() => { throw new Error("langfuse down"); });
    const { tasks, coordinator } = makeCoordinator();
    registerM2IssueSyncWork(db, coordinator, {
      companyId: company,
      reader: providerDown,
      canRun: () => true,
      now: () => new Date(clock),
    } satisfies M2IssueSyncWorkerOptions);
    const task = tasks[0]!;
    const signal = new AbortController().signal;

    // The first failure arms the remote cool-down.
    await task.run(signal);
    expect(providerDown.readScore).toHaveBeenCalledTimes(1);

    // History recorded while the provider is unavailable is still durable, and
    // the sweep notices it as pending local work.
    clock = base + 10_000;
    for (const note of ["first", "second"]) {
      await db.insert(personVerdicts).values({
        id: randomUUID(),
        companyId: company,
        runId: run.id,
        issueId: issue.id,
        issueKey: run.issueKey!,
        runNumber: run.runNumber!,
        agentId: agent,
        actorId: "user-1",
        value: "sent_back",
        note,
        decidedAt: new Date(base - 60 * 60_000),
      });
    }
    expect(await task.hasPending()).toBe(true);

    await task.run(signal);
    // The repair happened locally: the count caught up and the provider was
    // not read a second time.
    expect(providerDown.readScore).toHaveBeenCalledTimes(1);
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(2);
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T11:56:00.000Z");
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 60_000);
  });

  it("counts only stored sent-back verdicts", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    await db.insert(personVerdicts).values({
      id: randomUUID(),
      companyId: company,
      runId: run.id,
      issueId: issue.id,
      issueKey: "ORG-101",
      runNumber: run.runNumber!,
      agentId: agent,
      actorId: "user-1",
      value: "accepted",
      decidedAt: new Date(),
    });
    expect(await repairM2SentBackCounts(db, { companyId: company })).toBe(0);
    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(0);
  });

  it("registers a local-only worker when the company is valid but provider settings are not", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    const run = await makeRun(company, agent, issue.id);
    await db.insert(personVerdicts).values({
      id: randomUUID(),
      companyId: company,
      runId: run.id,
      issueId: issue.id,
      issueKey: "ORG-101",
      runNumber: run.runNumber!,
      agentId: agent,
      actorId: "user-1",
      value: "sent_back",
      decidedAt: new Date(),
    });

    const { tasks, coordinator } = makeCoordinator();
    const worker = registerConfiguredM2IssueSyncWork(db, coordinator, {
      canRun: () => true,
      env: { ...validEnv(company), PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" },
    });
    expect(worker).not.toBeNull();
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    await task.run(new AbortController().signal);

    const [row] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(row!.sentBackCount).toBe(1);
    // No score worker is configured, so the next pass is count-only.
    expect(await task.hasPending()).toBe(false);
  });

  it("stands down when there is no usable company scope", () => {
    const { tasks, coordinator } = makeCoordinator();
    expect(registerConfiguredM2IssueSyncWork(db, coordinator, {
      canRun: () => true,
      env: { PAPERCLIP_M2_LANGFUSE_URL: "not a url" },
    })).toBeNull();
    expect(registerConfiguredM2IssueSyncWork(db, coordinator, {
      canRun: () => true,
      env: { ...validEnv("company-1") },
    })).toBeNull();
    expect(tasks).toHaveLength(0);
  });

  it("paces a due batch on the worker interval instead of bouncing immediately", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const base = new Date("2026-12-04T12:00:00.000Z").getTime();

    const { tasks, coordinator } = makeCoordinator();
    registerM2IssueSyncWork(db, coordinator, {
      companyId: company,
      reader: reader({ score: 5, scoreAsOf: new Date() }),
      canRun: () => true,
      now: () => new Date(base),
    } satisfies M2IssueSyncWorkerOptions);
    const task = tasks[0]!;

    expect(await task.hasPending()).toBe(true);
    expect(task.nextRunAt?.()).toBe(base + 5_000);
  });

  it("cools down the provider after one sweep failure and lets local counts continue", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const first = await makeIssue(company);
    const second = await makeIssue(company);
    await makeRun(company, agent, first.id);
    await makeRun(company, agent, second.id);

    const base = new Date("2026-12-04T12:00:00.000Z").getTime();
    let clock = base;
    const providerDown = reader(() => { throw new Error("langfuse down"); });
    const { tasks, coordinator } = makeCoordinator();
    registerM2IssueSyncWork(db, coordinator, {
      companyId: company,
      reader: providerDown,
      canRun: () => true,
      now: () => new Date(clock),
    } satisfies M2IssueSyncWorkerOptions);
    const task = tasks[0]!;
    const signal = new AbortController().signal;

    // The first failure ends the sweep; the second candidate is not attempted.
    await task.run(signal);
    expect(providerDown.readScore).toHaveBeenCalledTimes(1);

    clock = base + 5_000;
    await task.run(signal);
    expect(providerDown.readScore).toHaveBeenCalledTimes(1);
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 60_000);

    // A notification just before the cool-down ends still stays local.
    clock = base + 59_999;
    await task.run(signal);
    expect(providerDown.readScore).toHaveBeenCalledTimes(1);

    clock = base + 60_000;
    await task.run(signal);
    expect(providerDown.readScore).toHaveBeenCalledTimes(2);
  });

  it("treats a publish failure as a local error rather than a provider failure", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const first = await makeIssue(company);
    const second = await makeIssue(company);
    await makeRun(company, agent, first.id);
    await makeRun(company, agent, second.id);
    const base = new Date("2026-12-04T12:00:00.000Z").getTime();
    // `first` is never claimed, so nulls-first selection puts it first;
    // `second` is due but ordered after it.
    await db.update(issues).set({
      scoreSyncCheckedAt: new Date(base - 10 * 60_000),
    }).where(eq(issues.id, second.id));

    await db.execute(sql`create function m2_test_publish_failure() returns trigger language plpgsql as $$
      begin
        raise exception 'm2 test publish failure';
      end
    $$`);
    await db.execute(sql`create trigger m2_test_publish_failure before update on issues
      for each row when (new.score is distinct from old.score)
      execute function m2_test_publish_failure()`);

    let clock = base;
    const scoreReader = reader({ score: 8, scoreAsOf: new Date("2026-12-04T11:30:00.000Z") });
    const { tasks, coordinator } = makeCoordinator();
    registerM2IssueSyncWork(db, coordinator, {
      companyId: company,
      reader: scoreReader,
      canRun: () => true,
      now: () => new Date(clock),
    } satisfies M2IssueSyncWorkerOptions);
    const task = tasks[0]!;
    const signal = new AbortController().signal;

    // The read succeeded; only the publish failed, and that failure reaches the
    // coordinator instead of being folded into a provider failure.
    const failure = await task.run(signal).then(
      () => null,
      (error: unknown) => error as Error & { cause?: Error },
    );
    // The aggregate error is the publish statement itself, not a provider
    // read, so the coordinator sees a local database fault.
    expect(failure?.message).toMatch(/Failed query: update "issues"/);
    expect(failure?.cause?.message).toMatch(/m2 test publish failure/);
    expect(scoreReader.readScore).toHaveBeenCalledTimes(1);
    let [row] = await db.select().from(issues).where(eq(issues.id, first.id));
    expect(row!.score).toBeNull();
    expect(row!.scoreSyncCheckedAt?.toISOString()).toBe("2026-12-04T12:00:00.000Z");

    // No cool-down was armed: five seconds later another due issue is read,
    // exactly as it would be with no provider failure.
    await db.execute(sql`drop trigger m2_test_publish_failure on issues`);
    clock = base + 5_000;
    await task.run(signal);
    expect(scoreReader.readScore).toHaveBeenCalledTimes(2);
    [row] = await db.select().from(issues).where(eq(issues.id, first.id));
    expect(row!.score).toBeNull();
    const [secondRow] = await db.select().from(issues).where(eq(issues.id, second.id));
    expect(secondRow!.score).toBe(8);
  });

  it("does not query while draining", async () => {
    const company = await makeCompany();
    const agent = await makeAgent(company);
    const issue = await makeIssue(company);
    await makeRun(company, agent, issue.id);
    const scoreReader = reader({ score: 5, scoreAsOf: new Date() });

    const { tasks, coordinator } = makeCoordinator();
    registerM2IssueSyncWork(db, coordinator, {
      companyId: company,
      reader: scoreReader,
      canRun: () => false,
      now: () => new Date("2026-12-04T12:00:00.000Z"),
    });
    const task = tasks[0]!;
    await task.run(new AbortController().signal);
    expect(scoreReader.readScore).not.toHaveBeenCalled();
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(new Date("2026-12-04T12:00:00.000Z").getTime() + 5_000);
  });
});
