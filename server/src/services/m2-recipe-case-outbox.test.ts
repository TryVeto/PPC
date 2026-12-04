import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, projects } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import {
  canExportM2RecipeCaseIssue,
  deliverM2RecipeCases,
  recipeCases,
  recordM2RecipeCase,
  registerConfiguredM2RecipeCaseDeliveryWork,
  registerM2RecipeCaseDeliveryWork,
  type M2RecipeCaseRun,
  type M2RecipeCaseTransport,
} from "./m2-recipe-case-outbox.js";
import { createM2LangfuseCases } from "./m2-langfuse-case.js";
import { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";

// A captured case is the evidence Wave 1 escrow feedback is built from, so the
// row must commit before any network call, stay immutable per run, and never
// export a task that has since become private.
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(`Skipping recipe case outbox tests: ${support.reason ?? "unsupported environment"}`);
}

const AT = "2026-12-04T12:00:00.000Z";
const RECIPE_ID = "escrow-feedback";
const RECIPE_VERSION = 4;

describePostgres("M2 recipe case outbox", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recipe-case-outbox-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, 60_000);

  afterEach(async () => {
    await db.delete(recipeCases);
    await db.delete(activityLog);
    // Task privacy ancestry references tasks, so clear the tree before the rest.
    await db.update(issues).set({ privacyRootIssueId: null, privacyParentIssueId: null });
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function makeCompany(label = "Case") {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const [row] = await db.insert(companies)
      .values({ name: `${label} ${suffix}`, issuePrefix: `C${suffix.slice(0, 3)}` })
      .returning({ id: companies.id });
    return row!.id;
  }

  async function makeAgents(companyId: string) {
    const [agent] = await db.insert(agents)
      .values({ companyId, name: `Case agent ${randomUUID().slice(0, 8)}` })
      .returning({ id: agents.id });
    return agent!.id;
  }

  async function makeIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase();
    const [row] = await db.insert(issues).values({
      companyId,
      identifier: `CSE-${suffix}`,
      title: "Escrow handoff is lost after the wire",
      description: "The handoff must be confirmed before Friday.",
      status: "in_progress",
      recipeId: RECIPE_ID,
      recipeVersion: RECIPE_VERSION,
      ...overrides,
    }).returning({ id: issues.id });
    return row!.id;
  }

  /** The run join trigger assigns the ordinal, key and pin from the task. */
  async function makeRun(companyId: string, overrides: { issueId?: string } = {}) {
    const agentId = await makeAgents(companyId);
    const issueId = overrides.issueId ?? await makeIssue(companyId);
    const [stored] = await db.insert(heartbeatRuns)
      .values({ companyId, agentId, scopeKind: "issue", issueId, status: "succeeded" })
      .returning({
        id: heartbeatRuns.id,
        issueKey: heartbeatRuns.issueKey,
        runNumber: heartbeatRuns.runNumber,
        recipeId: heartbeatRuns.recipeId,
        recipeVersion: heartbeatRuns.recipeVersion,
      });
    return {
      id: stored!.id,
      companyId,
      issueId,
      issueKey: stored!.issueKey!,
      runNumber: stored!.runNumber!,
      agentId,
      recipeId: stored!.recipeId!,
      recipeVersion: stored!.recipeVersion!,
    } satisfies M2RecipeCaseRun;
  }

  const snapshot = (title = "Escrow handoff is lost after the wire", description: string | null =
    "The handoff must be confirmed before Friday.") => ({ title, description });

  function makeTransport(options: { onDeliver?: () => Promise<void> | void } = {}) {
    const delivered: Parameters<M2RecipeCaseTransport["deliverCase"]>[0][] = [];
    const transport: M2RecipeCaseTransport = {
      async deliverCase(item) {
        delivered.push(item);
        await options.onDeliver?.();
      },
    };
    return { transport, delivered };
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
    return {
      tasks,
      coordinator: coordinator as unknown as Parameters<typeof registerM2RecipeCaseDeliveryWork>[1],
    };
  }

  async function makeDue(caseId: string, at = AT) {
    await db.update(recipeCases).set({ nextAttemptAt: new Date(at) }).where(eq(recipeCases.id, caseId));
  }

  it("wakes an idle registered worker after the committed case", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const { transport, delivered } = makeTransport();
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: error => errors.push(error),
    });
    try {
      await registerM2RecipeCaseDeliveryWork(db, coordinator, {
        companyId,
        transport,
        canRun: () => true,
      }).ready;
      expect(delivered).toHaveLength(0);
      const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
      await vi.waitFor(async () => {
        const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
        expect(row?.deliveredAt).toBeInstanceOf(Date);
      }, { timeout: 5_000 });
      expect(delivered).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  });

  it("persists the snapshot, pin, note, and audit before any delivery", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const input = snapshot("  Escrow handoff  ", "  The handoff was lost.  ");

    const receipt = await recordM2RecipeCase(db, {
      run,
      actorId: "user-1",
      input,
      note: "  Reviewer saw the wire copy.  ",
    });

    expect(receipt).toMatchObject({
      runId: run.id,
      recipeId: RECIPE_ID,
      recipeVersion: RECIPE_VERSION,
      label: `${run.issueKey} · Run ${run.runNumber}`,
      note: "Reviewer saw the wire copy.",
      deliveryStatus: "pending",
    });
    expect(receipt.id).toMatch(/^[0-9a-f]{64}$/);

    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row).toMatchObject({
      companyId,
      runId: run.id,
      issueId: run.issueId,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      agentId: run.agentId,
      actorId: "user-1",
      recipeId: RECIPE_ID,
      recipeVersion: RECIPE_VERSION,
      datasetName: `paperclip-cases/${RECIPE_ID}`,
      input: { title: "Escrow handoff", description: "The handoff was lost." },
      outputRef: `/api/heartbeat-runs/${run.id}`,
      note: "Reviewer saw the wire copy.",
      attempts: 0,
      leaseToken: null,
      leaseUntil: null,
      deliveredAt: null,
    });

    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "heartbeat.recipe_case"),
    ));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entityType: "heartbeat_run",
      entityId: run.id,
      runId: run.id,
      actorId: "user-1",
    });
    const serialized = JSON.stringify(audit);
    expect(serialized).not.toContain("Reviewer saw the wire copy");
    expect(serialized).not.toContain("The handoff was lost");
  });

  it("resolves a repeated capture to the same case and audit, with or without the stored note", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);

    const first = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "Check the wire copy.",
    });
    const same = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "Check the wire copy.",
    });
    const withoutNote = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });

    expect(same).toEqual(first);
    expect(withoutNote).toEqual(first);
    expect(await db.select().from(recipeCases)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "heartbeat.recipe_case")))
      .toHaveLength(1);
  });

  it("refuses a different note on an existing case instead of dropping it", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const first = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });

    // A first capture without a note must not swallow a later review note.
    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "The tool result was truncated.",
    })).rejects.toMatchObject({ status: 409 });

    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, first.id));
    expect(row!.note).toBeNull();
    expect(row!.deliveredAt).toBeNull();
    expect(await db.select().from(recipeCases)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "heartbeat.recipe_case")))
      .toHaveLength(1);
  });

  it.each(["Check the wire copy.", "A different note."])(
    "keeps one row and audit when another capture races with note %s",
    async (secondNote) => {
      const companyId = await makeCompany();
      const run = await makeRun(companyId);
      const results = await Promise.allSettled(["Check the wire copy.", secondNote].map(note =>
        recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot(), note })));

      const [row, ...otherRows] = await db.select().from(recipeCases);
      expect(row).toBeDefined();
      expect(otherRows).toHaveLength(0);
      expect(await db.select().from(activityLog).where(eq(activityLog.action, "heartbeat.recipe_case")))
        .toHaveLength(1);
      if (secondNote === "Check the wire copy.") {
        expect(results).toEqual([
          { status: "fulfilled", value: expect.objectContaining({ id: row!.id, note: row!.note }) },
          { status: "fulfilled", value: expect.objectContaining({ id: row!.id, note: row!.note }) },
        ]);
      } else {
        expect(results).toEqual(expect.arrayContaining([
          { status: "fulfilled", value: expect.objectContaining({ id: row!.id, note: row!.note }) },
          { status: "rejected", reason: expect.objectContaining({ status: 409 }) },
        ]));
      }
    },
  );

  it("rejects an invalid snapshot, pin, or run identity at the seam", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);

    await expect(recordM2RecipeCase(db, {
      run: { ...run, id: "not-a-uuid" }, actorId: "user-1", input: snapshot(),
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run: { ...run, recipeVersion: 0 }, actorId: "user-1", input: snapshot(),
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run: { ...run, recipeId: "" }, actorId: "user-1", input: snapshot(),
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot("   "),
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: { title: "Task", description: 42 as unknown as string },
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "   ",
    })).rejects.toMatchObject({ status: 422 });

    expect(await db.select().from(recipeCases)).toHaveLength(0);
  });

  it("bounds the snapshot by rejecting instead of truncating what was reviewed", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);

    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot("a".repeat(1_001)),
    })).rejects.toMatchObject({ status: 422 });
    await expect(recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot("Task", "d".repeat(32_001)),
    })).rejects.toMatchObject({ status: 422 });

    const accepted = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot("a".repeat(1_000), "d".repeat(32_000)),
    });
    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, accepted.id));
    expect(row!.input.title).toHaveLength(1_000);
    expect(row!.input.description).toHaveLength(32_000);
  });

  it("delivers the persisted snapshot with the server-derived dataset and reference", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "Wire copy attached.",
    });
    await makeDue(receipt.id);
    const { transport, delivered } = makeTransport();

    const summary = await deliverM2RecipeCases(db, {
      companyId,
      transport,
      now: () => new Date(AT),
    });

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retrying: 0 });
    expect(delivered).toEqual([{
      id: receipt.id,
      companyId,
      datasetName: `paperclip-cases/${RECIPE_ID}`,
      runId: run.id,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      recipeId: RECIPE_ID,
      recipeVersion: RECIPE_VERSION,
      input: { title: "Escrow handoff is lost after the wire", description: "The handoff must be confirmed before Friday." },
      outputRef: `/api/heartbeat-runs/${run.id}`,
      note: "Wire copy attached.",
    }]);
  });

  it("keeps pending and backs off when the task becomes private after capture", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id);
    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, run.issueId));
    const { transport, delivered } = makeTransport();

    const summary = await deliverM2RecipeCases(db, { companyId, transport, now: () => new Date(AT) });

    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retrying: 1 });
    expect(delivered).toHaveLength(0);
    expect(await canExportM2RecipeCaseIssue(db, companyId, run.issueId)).toBe(false);
    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.attempts).toBe(1);
    expect(row!.deliveredAt).toBeNull();
    expect(row!.leaseToken).toBeNull();
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-04T12:00:05.000Z");
  });

  it("captures and delivers a finished public run and project", async () => {
    const companyId = await makeCompany();
    const [project] = await db.insert(projects)
      .values({ companyId, name: "Completed escrow", status: "completed" })
      .returning({ id: projects.id });
    const issueId = await makeIssue(companyId, { status: "done", projectId: project!.id });
    const run = await makeRun(companyId, { issueId });

    // Acceptance closes the task, so a finished public task stays capturable.
    expect(await canExportM2RecipeCaseIssue(db, companyId, issueId)).toBe(true);
    const receipt = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "Kept after acceptance.",
    });

    await makeDue(receipt.id);
    const { transport, delivered } = makeTransport();
    const summary = await deliverM2RecipeCases(db, { companyId, transport, now: () => new Date(AT) });

    expect(summary).toMatchObject({ claimed: 1, delivered: 1, retrying: 0 });
    expect(delivered).toHaveLength(1);
    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.deliveredAt).not.toBeNull();
  });

  it("decides export eligibility from visibility, privacy, and personal rules, not lifecycle", async () => {
    const companyId = await makeCompany();
    const openIssue = await makeIssue(companyId);
    expect(await canExportM2RecipeCaseIssue(db, companyId, openIssue)).toBe(true);

    // Finished work is still public work.
    const done = await makeIssue(companyId, { status: "done" });
    expect(await canExportM2RecipeCaseIssue(db, companyId, done)).toBe(true);
    const cancelled = await makeIssue(companyId, { status: "cancelled" });
    expect(await canExportM2RecipeCaseIssue(db, companyId, cancelled)).toBe(true);

    const [openProject] = await db.insert(projects)
      .values({ companyId, name: "Escrow" }).returning({ id: projects.id });
    const projectIssue = await makeIssue(companyId, { projectId: openProject!.id });
    expect(await canExportM2RecipeCaseIssue(db, companyId, projectIssue)).toBe(true);

    const [completedProject] = await db.insert(projects)
      .values({ companyId, name: "Completed escrow", status: "completed" }).returning({ id: projects.id });
    const completedProjectIssue = await makeIssue(companyId, { projectId: completedProject!.id });
    expect(await canExportM2RecipeCaseIssue(db, companyId, completedProjectIssue)).toBe(true);

    const [archivedProject] = await db.insert(projects)
      .values({ companyId, name: "Archived escrow", archivedAt: new Date() }).returning({ id: projects.id });
    const archivedProjectIssue = await makeIssue(companyId, { projectId: archivedProject!.id });
    expect(await canExportM2RecipeCaseIssue(db, companyId, archivedProjectIssue)).toBe(true);

    // Visibility still decides: private projects and inherited privacy stay out.
    const [privateProject] = await db.insert(projects)
      .values({ companyId, name: "Private escrow", visibility: "private" }).returning({ id: projects.id });
    const privateProjectIssue = await makeIssue(companyId, { projectId: privateProject!.id });
    expect(await canExportM2RecipeCaseIssue(db, companyId, privateProjectIssue)).toBe(false);

    const [privateParent] = await db.insert(issues).values({
      companyId,
      identifier: `CSE-${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      title: "Private parent",
      status: "in_progress",
      visibility: "private",
    }).returning({ id: issues.id });
    const inherited = await makeIssue(companyId, { privacyParentIssueId: privateParent!.id });
    expect(await canExportM2RecipeCaseIssue(db, companyId, inherited)).toBe(false);

    const personal = await makeIssue(companyId, {
      originKind: "responsibility_dashboard",
      originId: "user-1",
      responsibleUserId: "user-1",
    });
    expect(await canExportM2RecipeCaseIssue(db, companyId, personal)).toBe(false);

    const chatAgentId = await makeAgents(companyId);
    const directChat = await makeIssue(companyId, {
      conversationUserId: "user-1",
      conversationAgentId: chatAgentId,
      assigneeAgentId: chatAgentId,
      conversationState: "waiting",
    });
    expect(await canExportM2RecipeCaseIssue(db, companyId, directChat)).toBe(false);

    const [other] = await db.insert(companies)
      .values({ name: `Other ${randomUUID().slice(0, 8)}`, issuePrefix: "OTH" }).returning({ id: companies.id });
    expect(await canExportM2RecipeCaseIssue(db, other!.id, openIssue)).toBe(false);
  });

  it("keeps cases inside their company", async () => {
    const mine = await makeCompany("Mine");
    const other = await makeCompany("Other");
    const run = await makeRun(mine);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id);

    const { transport } = makeTransport();
    expect(await deliverM2RecipeCases(db, { companyId: other, transport, now: () => new Date(AT) }))
      .toMatchObject({ claimed: 0 });

    const foreignKeys = await db.execute(sql`
      select kcu.column_name
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu
        on kcu.constraint_name = tc.constraint_name and kcu.table_name = tc.table_name
      where tc.table_name = 'recipe_cases' and tc.constraint_type = 'FOREIGN KEY'
    `) as unknown as Array<{ column_name: string }>;
    expect(foreignKeys.map(row => row.column_name)).toEqual(["company_id"]);
  });

  it("lets only one worker claim a due case under the 60s lease", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const { transport } = makeTransport({ onDeliver: async () => { entered(); await gate; } });
    const now = () => new Date(AT);

    const first = deliverM2RecipeCases(db, { companyId, transport, now });
    await started;

    const second = await deliverM2RecipeCases(db, { companyId, transport, now });
    expect(second).toMatchObject({ claimed: 0, delivered: 0 });

    release();
    expect(await first).toMatchObject({ claimed: 1, delivered: 1, retrying: 0 });

    const [row] = await db.select().from(recipeCases);
    expect(row!.deliveredAt).not.toBeNull();
    expect(row!.leaseToken).toBeNull();
    expect(row!.leaseUntil).toBeNull();
  });

  it("fences a stale acknowledgement and lets a fresh worker recover after the lease expires", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id);

    const leaseUntil = new Date("2026-12-04T12:02:00.000Z");
    const { transport } = makeTransport({
      onDeliver: async () => {
        await db.execute(sql`
          update recipe_cases
          set lease_token = ${randomUUID()}, lease_until = ${leaseUntil}
          where id = ${receipt.id}`);
      },
    });

    const summary = await deliverM2RecipeCases(db, { companyId, transport, now: () => new Date(AT) });

    expect(summary).toMatchObject({ claimed: 1, delivered: 0 });
    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.deliveredAt).toBeNull();

    const fresh = makeTransport();
    const now = () => leaseUntil;
    expect(await deliverM2RecipeCases(db, { companyId, transport: fresh.transport, now }))
      .toMatchObject({ claimed: 1, delivered: 1 });
    expect(await deliverM2RecipeCases(db, { companyId, transport: fresh.transport, now }))
      .toMatchObject({ claimed: 0, delivered: 0 });
    expect(fresh.delivered).toHaveLength(1);
  });

  it("schedules capped exponential backoff and never claims before it is due", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id);

    const { transport } = makeTransport({ onDeliver: () => { throw new Error("langfuse down"); } });
    const at = (iso: string) => () => new Date(iso);

    expect(await deliverM2RecipeCases(db, { companyId, transport, now: at("2026-12-04T12:00:00.000Z") }))
      .toMatchObject({ claimed: 1, delivered: 0, retrying: 1 });

    let [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.attempts).toBe(1);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-04T12:00:05.000Z");

    expect(await deliverM2RecipeCases(db, { companyId, transport, now: at("2026-12-04T12:00:04.999Z") }))
      .toMatchObject({ claimed: 0 });

    await deliverM2RecipeCases(db, { companyId, transport, now: at("2026-12-04T12:00:05.000Z") });
    [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.attempts).toBe(2);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-04T12:00:15.000Z");

    await db.update(recipeCases).set({ attempts: 10 }).where(eq(recipeCases.id, receipt.id));
    await deliverM2RecipeCases(db, { companyId, transport, now: at("2026-12-04T12:00:15.000Z") });
    [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.attempts).toBe(11);
    expect(row!.nextAttemptAt.toISOString()).toBe("2026-12-04T13:00:15.000Z");
  });

  it("records the acceptance time, not the batch start, on success", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    const start = new Date(AT);
    await makeDue(receipt.id, start.toISOString());

    let clock = new Date(start);
    const { transport } = makeTransport({
      onDeliver: async () => { clock = new Date(start.getTime() + 120_000); },
    });

    await deliverM2RecipeCases(db, { companyId, transport, now: () => new Date(clock) });

    const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
    expect(row!.deliveredAt?.toISOString()).toBe("2026-12-04T12:02:00.000Z");
  });

  it("wakes from the empty fallback, a retry deadline, or another worker's lease", async () => {
    const companyId = await makeCompany();
    const base = new Date(AT).getTime();
    const { tasks, coordinator } = makeCoordinator();
    registerM2RecipeCaseDeliveryWork(db, coordinator, {
      companyId,
      transport: makeTransport().transport,
      canRun: () => true,
      now: () => new Date(base),
    });
    const task = tasks[0]!;

    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 60_000);

    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, { run, actorId: "user-1", input: snapshot() });
    await makeDue(receipt.id, new Date(base + 5_000).toISOString());
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 5_000);

    await db.update(recipeCases).set({
      nextAttemptAt: new Date(base - 1_000),
      leaseToken: randomUUID(),
      leaseUntil: new Date(base + 30_000),
    }).where(eq(recipeCases.id, receipt.id));
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 30_000);

    await db.update(recipeCases).set({ leaseUntil: new Date(base - 1_000) })
      .where(eq(recipeCases.id, receipt.id));
    expect(await task.hasPending()).toBe(true);
    expect(task.nextRunAt?.()).toBe(base - 1_000);
  });

  it("does not claim or retry while draining, including between attempts", async () => {
    const companyId = await makeCompany();
    const firstRun = await makeRun(companyId);
    const secondRun = await makeRun(companyId);
    const first = await recordM2RecipeCase(db, { run: firstRun, actorId: "user-1", input: snapshot() });
    const second = await recordM2RecipeCase(db, { run: secondRun, actorId: "user-1", input: snapshot() });
    await makeDue(first.id, AT);
    await makeDue(second.id, "2026-12-04T12:00:00.001Z");
    const base = new Date("2026-12-04T12:00:05.000Z").getTime();
    const { tasks, coordinator } = makeCoordinator();
    const idleTransport = makeTransport();
    registerM2RecipeCaseDeliveryWork(db, coordinator, {
      companyId,
      transport: idleTransport.transport,
      canRun: () => false,
      now: () => new Date(base),
    });
    const task = tasks[0]!;
    await task.run(new AbortController().signal);
    expect(idleTransport.delivered).toHaveLength(0);
    const untouched = await db.select().from(recipeCases);
    expect(untouched.every(row => row.attempts === 0 && row.leaseToken === null)).toBe(true);
    expect(await task.hasPending()).toBe(false);
    expect(task.nextRunAt?.()).toBe(base + 5_000);

    // Drain starting mid-batch stops the next claim, not just the sweep.
    let allowed = true;
    const { transport, delivered } = makeTransport({ onDeliver: () => { allowed = false; } });
    const summary = await deliverM2RecipeCases(db, {
      companyId,
      transport,
      now: () => new Date(base),
      canStartAttempt: () => allowed,
    });
    expect(summary).toMatchObject({ claimed: 1, delivered: 1 });
    expect(delivered).toHaveLength(1);
    const waiting = await db.select().from(recipeCases).where(eq(recipeCases.id, second.id));
    expect(waiting[0]!.attempts).toBe(0);
    expect(waiting[0]!.leaseToken).toBeNull();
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
      expect(registerConfiguredM2RecipeCaseDeliveryWork(db, coordinator, {
        canRun: () => true,
        env,
      })).toBeNull();
    }
    expect(tasks).toHaveLength(0);

    // The same settings, only complete, do register — construction never fetches.
    expect(registerConfiguredM2RecipeCaseDeliveryWork(db, coordinator, {
      canRun: () => true,
      env: valid,
    })).not.toBeNull();
    expect(tasks).toHaveLength(1);
  });

  it("delivers one dataset item across a lost acknowledgement", async () => {
    const companyId = await makeCompany();
    const run = await makeRun(companyId);
    const receipt = await recordM2RecipeCase(db, {
      run, actorId: "user-1", input: snapshot(), note: "Wire copy attached.",
    });
    await makeDue(receipt.id);

    // A fake Langfuse that commits the item, then drops the acknowledgement.
    const items = new Map<string, unknown>();
    let posts = 0;
    let failNextPost = true;
    let server!: Server;
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const prefix = "/api/public/dataset-items/";
      if (req.method === "GET" && url.pathname.startsWith(prefix)) {
        const id = decodeURIComponent(url.pathname.slice(prefix.length));
        const item = items.get(id);
        if (!item) { res.writeHead(404).end(); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(item));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/public/dataset-items") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        posts += 1;
        const item = {
          id: body.id,
          datasetName: body.datasetName,
          input: body.input,
          metadata: body.metadata,
          status: "ACTIVE",
          expectedOutput: null,
        };
        items.set(String(body.id), item);
        if (failNextPost) {
          failNextPost = false;
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(item));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fake Langfuse did not bind");
    const env = {
      PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
      PAPERCLIP_M2_LANGFUSE_URL: `http://127.0.0.1:${address.port}`,
      PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
      PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
    } satisfies NodeJS.ProcessEnv;
    const transport = createM2LangfuseCases(env);

    try {
      const first = await deliverM2RecipeCases(db, {
        companyId, transport, now: () => new Date(AT),
      });
      expect(first).toMatchObject({ claimed: 1, delivered: 0, retrying: 1 });
      expect(posts).toBe(1);

      const second = await deliverM2RecipeCases(db, {
        companyId, transport, now: () => new Date("2026-12-04T12:00:05.000Z"),
      });
      expect(second).toMatchObject({ claimed: 1, delivered: 1, retrying: 0 });

      // The stored item is read first and accepted, so it is never posted twice.
      expect(posts).toBe(1);
      expect(items.size).toBe(1);
      const [stored] = [...items.values()] as Array<Record<string, unknown>>;
      expect(stored).toMatchObject({
        id: receipt.id,
        datasetName: `paperclip-cases/${RECIPE_ID}`,
        input: {
          title: "Escrow handoff is lost after the wire",
          description: "The handoff must be confirmed before Friday.",
        },
        metadata: {
          companyId,
          runId: run.id,
          issueKey: run.issueKey,
          runNumber: run.runNumber,
          recipeId: RECIPE_ID,
          recipeVersion: RECIPE_VERSION,
          outputRef: `/api/heartbeat-runs/${run.id}`,
          note: "Wire copy attached.",
        },
      });
      const [row] = await db.select().from(recipeCases).where(eq(recipeCases.id, receipt.id));
      expect(row!.deliveredAt).not.toBeNull();
      await expect(recordM2RecipeCase(db, {
        run, actorId: "user-1", input: snapshot(), note: "Wire copy attached.",
      })).resolves.toEqual({ ...receipt, deliveryStatus: "delivered" });
      expect(posts).toBe(1);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}
