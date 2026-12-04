import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  personVerdicts,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { readM2CookbookStats } from "./m2-cookbook-stats.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(`Skipping cookbook stats tests: ${support.reason ?? "unsupported environment"}`);
}

const RECIPE = "escrow-feedback";
const VERSION = 4;
const NOW = new Date("2026-12-04T12:00:00.000Z");
const DECIDED = "2026-12-04T10:00:00.000Z";

type StoredRun = {
  id: string;
  companyId: string;
  issueId: string;
  issueKey: string;
  runNumber: number;
  agentId: string;
};

type Entry = {
  run: StoredRun;
  traceId: string | null;
  /** Override the usage page(s) for this trace. */
  usage?: (url: URL) => Response;
};

// Langfuse stamps every observation with its trace. The harness follows suit so
// a row only names another trace when a test says so deliberately.
let pageTraceId = "";

function page(data: unknown[], meta: Record<string, unknown> = {}) {
  return Response.json({
    data: data.map(row => (row && typeof row === "object" && !Array.isArray(row)
      ? { traceId: pageTraceId, ...(row as Record<string, unknown>) }
      : row)),
    meta,
  }, { status: 200 });
}

function generation(totalCost: unknown, id = `gen-${randomUUID().slice(0, 8)}`) {
  return { id, type: "GENERATION", totalCost };
}

function upstream(options: {
  companyId: string;
  entries: Entry[];
  beforeRespond?: (url: URL) => Promise<void> | void;
  intercept?: (url: URL) => Response | undefined;
}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const requestedRunIds: string[] = [];
  let active = 0;
  let peak = 0;

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), init: init ?? {} });
    active += 1;
    peak = Math.max(peak, active);
    try {
      await options.beforeRespond?.(url);
      const intercepted = options.intercept?.(url);
      if (intercepted) return intercepted;

      const sessionId = url.searchParams.get("sessionId");
      if (sessionId) {
        const filter = JSON.parse(url.searchParams.get("filter") ?? "[]") as Array<{ key?: string; value?: string }>;
        const runId = filter.find(item => item.key === "attributes.paperclip.run.id")?.value ?? "";
        requestedRunIds.push(runId);
        const entry = options.entries.find(candidate => candidate.run.id === runId);
        if (!entry || entry.traceId === null) return page([]);
        return page([{
          id: `root-${entry.run.id}`,
          traceId: entry.traceId,
          sessionId: entry.run.issueKey,
          isRootObservation: true,
          startTime: DECIDED,
          metadata: {
            runNumber: entry.run.runNumber,
            agentId: entry.run.agentId,
            "attributes.paperclip.run.id": entry.run.id,
            "attributes.paperclip.company.id": options.companyId,
          },
        }]);
      }

      const traceId = url.searchParams.get("traceId");
      const entry = options.entries.find(candidate => candidate.traceId === traceId);
      if (!entry) return page([]);
      pageTraceId = traceId ?? "";
      return entry.usage ? entry.usage(url) : page([generation(0.5)]);
    } finally {
      active -= 1;
    }
  }) as unknown as typeof fetch;

  return { fetchImpl, calls, requestedRunIds, active: () => active, peak: () => peak };
}

function envFor(companyId: string): NodeJS.ProcessEnv {
  return {
    PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
    PAPERCLIP_M2_LANGFUSE_URL: "https://langfuse.example.test",
    PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
    PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
  };
}

describePostgres("M2 cookbook stats", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cookbook-stats-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
  }, 60_000);

  afterEach(async () => {
    await db.delete(personVerdicts);
    await db.delete(heartbeatRuns);
    await db.update(issues).set({ privacyRootIssueId: null, privacyParentIssueId: null, projectId: null });
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function makeCompany(label = "Stats") {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const [row] = await db.insert(companies)
      .values({ name: `${label} ${suffix}`, issuePrefix: `S${suffix.slice(0, 3)}` })
      .returning({ id: companies.id });
    return row!.id;
  }

  async function makeAgent(companyId: string) {
    const [row] = await db.insert(agents)
      .values({ companyId, name: `Stats agent ${randomUUID().slice(0, 8)}` })
      .returning({ id: agents.id });
    return row!.id;
  }

  async function makeIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const suffix = randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
    const [row] = await db.insert(issues).values({
      companyId,
      identifier: `STA-${suffix}`,
      title: "Escrow handoff is lost after the wire",
      status: "in_progress",
      recipeId: RECIPE,
      recipeVersion: VERSION,
      ...overrides,
    }).returning({ id: issues.id });
    return row!.id;
  }

  /** Insertion takes its ordinal and pin from the task, exactly like a live run. */
  async function makeRun(
    companyId: string,
    agentId: string,
    issueId: string,
    overrides: { status?: string; finishedAt?: Date } = {},
  ): Promise<StoredRun> {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      status: overrides.status ?? "succeeded",
      finishedAt: overrides.finishedAt ?? new Date(DECIDED),
    }).returning({
      id: heartbeatRuns.id,
      issueKey: heartbeatRuns.issueKey,
      runNumber: heartbeatRuns.runNumber,
    });
    if (!row?.issueKey || row.runNumber === null) throw new Error("the run join trigger did not assign identity");
    return { id: row.id, companyId, issueId, issueKey: row.issueKey, runNumber: row.runNumber, agentId };
  }

  async function makeVerdict(
    run: StoredRun,
    overrides: {
      value: "accepted" | "sent_back";
      decidedAt?: string;
      traceId?: string | null;
      deliveredAt?: Date | null;
    },
  ) {
    await db.insert(personVerdicts).values({
      id: randomUUID().replaceAll("-", ""),
      companyId: run.companyId,
      runId: run.id,
      issueId: run.issueId,
      issueKey: run.issueKey,
      runNumber: run.runNumber,
      agentId: run.agentId,
      actorId: "user-1",
      value: overrides.value,
      decidedAt: new Date(overrides.decidedAt ?? DECIDED),
      traceId: overrides.traceId === undefined ? null : overrides.traceId,
      deliveredAt: overrides.deliveredAt === undefined ? new Date(DECIDED) : overrides.deliveredAt,
    });
  }

  function read(companyId: string, fetchImpl: typeof fetch, overrides: { recipeId?: string; version?: number } = {}) {
    return readM2CookbookStats(
      db,
      { companyId, recipeId: overrides.recipeId ?? RECIPE, version: overrides.version ?? VERSION },
      { env: envFor(companyId), fetch: fetchImpl, now: () => NOW },
    );
  }

  it("samples only exact, finished, readable pins and reports no accepted work", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const otherCompanyId = await makeCompany("Other");
    const otherAgentId = await makeAgent(otherCompanyId);

    const eligibleIssue = await makeIssue(companyId);
    const eligible = await makeRun(companyId, agentId, eligibleIssue);
    const newerRecipe = await makeRun(companyId, agentId, await makeIssue(companyId, { recipeVersion: 5 }));
    const otherRecipe = await makeRun(companyId, agentId, await makeIssue(companyId, { recipeId: "handoff-review" }));
    const [project] = await db.insert(projects)
      .values({ companyId, name: `Private ${randomUUID().slice(0, 8)}`, visibility: "private" })
      .returning({ id: projects.id });
    const privateProject = await makeRun(companyId, agentId, await makeIssue(companyId, { projectId: project!.id }));
    const privateTask = await makeRun(companyId, agentId, await makeIssue(companyId, { visibility: "private" }));
    const running = await makeRun(companyId, agentId, await makeIssue(companyId), { status: "running" });
    const foreign = await makeRun(otherCompanyId, otherAgentId, await makeIssue(otherCompanyId));

    const harness = upstream({
      companyId,
      entries: [eligible, newerRecipe, otherRecipe, privateProject, privateTask, running, foreign]
        .map((run, index) => ({ run, traceId: index.toString(16).padStart(32, "0") })),
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats).toEqual({
      costPerAcceptedCents: null,
      accepted: 0,
      firstPass: null,
      asOf: NOW.toISOString(),
      source: "Langfuse",
      window: { runs: 1 },
    });
    expect(harness.requestedRunIds).toEqual([eligible.id]);
  });

  it("excludes hidden tasks, recorded conversations, privacy edges, and non-board work", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const openParent = await makeIssue(companyId);
    const parented = await makeRun(companyId, agentId, await makeIssue(companyId, { privacyParentIssueId: openParent }));
    const rooted = await makeRun(companyId, agentId, await makeIssue(companyId, { privacyRootIssueId: openParent }));
    const agentScope = await makeRun(companyId, agentId, await makeIssue(companyId, { scope: "agent" }));
    const hidden = await makeRun(companyId, agentId, await makeIssue(companyId, { hiddenAt: new Date() }));
    const conversation = await makeRun(companyId, agentId, await makeIssue(companyId, {
      scope: "board",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: randomUUID(),
      conversationState: "active",
    }));
    const open = await makeRun(companyId, agentId, await makeIssue(companyId));

    const harness = upstream({
      companyId,
      entries: [parented, rooted, agentScope, hidden, conversation, open]
        .map((run, index) => ({ run, traceId: (index + 1).toString(16).padStart(32, "0") })),
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.window.runs).toBe(1);
    expect(harness.requestedRunIds).toEqual([open.id]);
  });

  it("does not look up a sampled run whose task becomes private before its turn", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const laterIssue = await makeIssue(companyId);
    const later = await makeRun(companyId, agentId, laterIssue, {
      finishedAt: new Date("2026-12-04T09:59:00.000Z"),
    });
    const firstBatch = await Promise.all(Array.from({ length: 3 }, async () =>
      makeRun(companyId, agentId, await makeIssue(companyId))));
    let transition: Promise<unknown> | undefined;
    const harness = upstream({
      companyId,
      entries: [...firstBatch, later].map((run, index) => ({
        run,
        traceId: (index + 1).toString(16).padStart(32, "0"),
      })),
      beforeRespond: async () => {
        transition ??= db.update(issues).set({ visibility: "private" })
          .where(eq(issues.id, laterIssue)).then(() => undefined);
        await transition;
      },
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.window.runs).toBe(3);
    expect(harness.requestedRunIds.sort()).toEqual(firstBatch.map(run => run.id).sort());
  });

  it("keeps the 30 newest eligible runs when older candidates are ineligible", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const eligibleIssue = await makeIssue(companyId);
    const privateIssue = await makeIssue(companyId, { visibility: "private" });
    const eligible: StoredRun[] = [];
    const ineligible: StoredRun[] = [];
    for (let index = 0; index < 30; index += 1) {
      eligible.push(await makeRun(companyId, agentId, eligibleIssue, {
        finishedAt: new Date(NOW.getTime() - (200 - index) * 60_000),
      }));
    }
    // More than the old 120-candidate scan, all newer than every eligible run.
    for (let index = 0; index < 130; index += 1) {
      ineligible.push(await makeRun(companyId, agentId, privateIssue, {
        finishedAt: new Date(NOW.getTime() - (129 - index) * 60_000),
      }));
    }

    const harness = upstream({
      companyId,
      entries: [...eligible, ...ineligible]
        .map((run, index) => ({ run, traceId: (index + 1).toString(16).padStart(32, "0") })),
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.window.runs).toBe(30);
    expect([...harness.requestedRunIds].sort()).toEqual(eligible.map(run => run.id).sort());
  });

  it("rejects an observation that belongs to another trace", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const run = await makeRun(companyId, agentId, await makeIssue(companyId));
    const traceId = "2".repeat(32);
    await makeVerdict(run, { value: "accepted", traceId });

    for (const row of [
      { id: "foreign-generation", type: "GENERATION", traceId: "3".repeat(32), totalCost: 1 },
      { id: "foreign-span", type: "SPAN", traceId: "3".repeat(32) },
    ]) {
      const harness = upstream({
        companyId,
        entries: [{ run, traceId, usage: () => page([row]) }],
      });
      await expect(read(companyId, harness.fetchImpl), row.type).rejects.toMatchObject({ status: 503 });
    }
  });

  it("counts the latest delivered verdict per run only on the run's verified trace", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const first = await makeRun(companyId, agentId, issueId);
    const second = await makeRun(companyId, agentId, issueId);
    const third = await makeRun(companyId, agentId, issueId);
    const traces = ["a", "b", "c"].map(letter => letter.repeat(32));
    const [firstTrace, secondTrace, thirdTrace] = traces as [string, string, string];

    // The delivered decision on its own verified trace.
    await makeVerdict(first, { value: "accepted", traceId: firstTrace });
    // Delivered, but pinned to a trace this read never verified for the run.
    await makeVerdict(second, { value: "accepted", traceId: "9".repeat(32) });
    // The latest decision is still pending, so the older acceptance is not evidence.
    await makeVerdict(third, {
      value: "accepted",
      traceId: thirdTrace,
      decidedAt: "2026-12-04T11:00:00.000Z",
    });
    await makeVerdict(third, {
      value: "sent_back",
      traceId: thirdTrace,
      decidedAt: "2026-12-04T11:30:00.000Z",
      deliveredAt: null,
    });

    const harness = upstream({
      companyId,
      entries: [
        { run: first, traceId: firstTrace, usage: () => page([generation(0.25)]) },
        { run: second, traceId: secondTrace, usage: () => page([generation(0.25)]) },
        { run: third, traceId: thirdTrace, usage: () => page([generation(0.25)]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats).toMatchObject({
      accepted: 1,
      firstPass: 1,
      costPerAcceptedCents: 75,
      window: { runs: 3 },
    });
  });

  it("counts only Run 1 reviews toward firstPass", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const first = await makeRun(companyId, agentId, issueId);
    const second = await makeRun(companyId, agentId, issueId);
    const third = await makeRun(companyId, agentId, issueId);

    await makeVerdict(first, {
      value: "sent_back",
      traceId: "a".repeat(32),
      decidedAt: "2026-12-04T10:00:00.000Z",
    });
    await makeVerdict(second, {
      value: "accepted",
      traceId: "b".repeat(32),
      decidedAt: "2026-12-04T10:30:00.000Z",
    });
    await makeVerdict(third, {
      value: "accepted",
      traceId: "c".repeat(32),
      decidedAt: "2026-12-04T11:00:00.000Z",
    });

    const harness = upstream({
      companyId,
      entries: [
        { run: first, traceId: "a".repeat(32), usage: () => page([generation(0.1)]) },
        { run: second, traceId: "b".repeat(32), usage: () => page([generation(0.1)]) },
        { run: third, traceId: "c".repeat(32), usage: () => page([generation(0.1)]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.accepted).toBe(2);
    // Run 1 was sent back, so this task did not pass first time.
    expect(stats.firstPass).toBe(0);
    expect(stats.costPerAcceptedCents).toBe(15);
  });

  it("divides accepted Run 1 reviews by reviewed Run 1 reviews across issues", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const acceptedIssue = await makeIssue(companyId);
    const sentBackIssue = await makeIssue(companyId);
    const accepted = await makeRun(companyId, agentId, acceptedIssue);
    const acceptedAgain = await makeRun(companyId, agentId, acceptedIssue);
    const sentBack = await makeRun(companyId, agentId, sentBackIssue);

    await makeVerdict(accepted, { value: "accepted", traceId: "a".repeat(32) });
    await makeVerdict(acceptedAgain, { value: "accepted", traceId: "b".repeat(32) });
    await makeVerdict(sentBack, { value: "sent_back", traceId: "c".repeat(32) });

    const harness = upstream({
      companyId,
      entries: [
        { run: accepted, traceId: "a".repeat(32), usage: () => page([generation(0.1)]) },
        { run: acceptedAgain, traceId: "b".repeat(32), usage: () => page([generation(0.1)]) },
        { run: sentBack, traceId: "c".repeat(32), usage: () => page([generation(0.1)]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.accepted).toBe(2);
    // Two Run 1 reviews: one accepted, one sent back. Run 2 is not first pass.
    expect(stats.firstPass).toBe(0.5);
  });

  it("returns a null firstPass when no Run 1 was reviewed", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const first = await makeRun(companyId, agentId, issueId);
    const second = await makeRun(companyId, agentId, issueId);
    await makeVerdict(second, { value: "accepted", traceId: "b".repeat(32) });

    const harness = upstream({
      companyId,
      entries: [
        { run: first, traceId: "a".repeat(32), usage: () => page([generation(0.1)]) },
        { run: second, traceId: "b".repeat(32), usage: () => page([generation(0.1)]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats).toMatchObject({ accepted: 1, firstPass: null, window: { runs: 2 } });
  });

  it("sums priced generations including retries across cursor pages", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const run = await makeRun(companyId, agentId, await makeIssue(companyId));
    const traceId = "d".repeat(32);
    await makeVerdict(run, { value: "accepted", traceId });

    const harness = upstream({
      companyId,
      entries: [{
        run,
        traceId,
        usage: (url) => url.searchParams.get("cursor") === "page-2"
          ? page([generation(0.2, "retry-generation")])
          : page([{ id: "span-1", type: "SPAN", totalCost: 4 }, generation(0.1005, "first-generation")], { cursor: "page-2" }),
      }],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats.costPerAcceptedCents).toBe(30);

    const usageCalls = harness.calls
      .map(call => new URL(call.url))
      .filter(url => url.searchParams.has("traceId"));
    expect(usageCalls).toHaveLength(2);
    expect(usageCalls[0]!.searchParams.get("traceId")).toBe(traceId);
    expect(usageCalls[0]!.searchParams.get("fields")).toBe("usage");
    expect(usageCalls[0]!.searchParams.get("limit")).toBe("100");
    expect(usageCalls[0]!.searchParams.get("cursor")).toBeNull();
    expect(usageCalls[1]!.searchParams.get("cursor")).toBe("page-2");
  });

  it("returns a null cost, never zero, when a cost or a generation is missing", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const unpriced = await makeRun(companyId, agentId, issueId);
    const unpricedGeneration = await makeRun(companyId, agentId, issueId);
    await makeVerdict(unpriced, { value: "accepted", traceId: "e".repeat(32) });
    await makeVerdict(unpricedGeneration, { value: "sent_back", traceId: "7".repeat(32) });

    const harness = upstream({
      companyId,
      entries: [
        { run: unpriced, traceId: "e".repeat(32), usage: () => page([generation(null)]) },
        // A verified trace with no generation at all is missing spend, not zero.
        { run: unpricedGeneration, traceId: "7".repeat(32), usage: () => page([]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats).toMatchObject({
      costPerAcceptedCents: null,
      accepted: 1,
      firstPass: 1,
      window: { runs: 2 },
    });
  });

  it("counts a review on its verified trace even when that trace has no priced generation", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const untraced = await makeRun(companyId, agentId, issueId);
    const unpriced = await makeRun(companyId, agentId, issueId);
    // Both carry a delivered acceptance, but only the second run has a trace.
    await makeVerdict(untraced, { value: "accepted", traceId: "f".repeat(32) });
    await makeVerdict(unpriced, { value: "accepted", traceId: "0".repeat(32) });

    const harness = upstream({
      companyId,
      entries: [
        { run: untraced, traceId: null },
        { run: unpriced, traceId: "0".repeat(32), usage: () => page([]) },
      ],
    });

    const stats = await read(companyId, harness.fetchImpl);

    expect(stats).toMatchObject({ accepted: 1, firstPass: null, costPerAcceptedCents: null, window: { runs: 2 } });
  });

  it("counts a run once its trace is indexed and never caches the miss", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const run = await makeRun(companyId, agentId, await makeIssue(companyId));
    const traceId = "8".repeat(32);
    await makeVerdict(run, { value: "accepted", traceId });

    // First GET: the run is in the window but Langfuse has not indexed its
    // trace. The run stays sampled and uncounted, and its spend is unknown
    // rather than zero.
    const missing = upstream({ companyId, entries: [{ run, traceId: null }] });
    expect(await read(companyId, missing.fetchImpl)).toEqual({
      costPerAcceptedCents: null,
      accepted: 0,
      firstPass: null,
      asOf: NOW.toISOString(),
      source: "Langfuse",
      window: { runs: 1 },
    });

    // The next GET asks the provider again: indexing is not a negative cache.
    const indexed = upstream({
      companyId,
      entries: [{ run, traceId, usage: () => page([generation(0.25)]) }],
    });
    expect(await read(companyId, indexed.fetchImpl)).toEqual({
      costPerAcceptedCents: 25,
      accepted: 1,
      firstPass: 1,
      asOf: NOW.toISOString(),
      source: "Langfuse",
      window: { runs: 1 },
    });
  });

  it("fails closed with a sanitized 503 for provider failures and bounded scans", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const run = await makeRun(companyId, agentId, await makeIssue(companyId));
    const traceId = "1".repeat(32);
    await makeVerdict(run, { value: "accepted", traceId });

    const failure = upstream({
      companyId,
      entries: [{
        run,
        traceId,
        usage: () => new Response("private upstream body", { status: 500 }),
      }],
    });
    const error = await read(companyId, failure.fetchImpl).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 503 });
    expect(String((error as Error).message)).not.toContain("private upstream body");

    const traceFailure = upstream({
      companyId,
      entries: [{ run, traceId }],
      intercept: url => url.searchParams.has("sessionId") ? new Response(null, { status: 500 }) : undefined,
    });
    await expect(read(companyId, traceFailure.fetchImpl)).rejects.toMatchObject({ status: 503 });

    const loop = upstream({
      companyId,
      entries: [{
        run,
        traceId,
        usage: () => page([generation(0.5)], { cursor: "same-cursor" }),
      }],
    });
    await expect(read(companyId, loop.fetchImpl)).rejects.toMatchObject({ status: 503 });

    const oversized = upstream({
      companyId,
      entries: [{ run, traceId, usage: () => new Response("x".repeat(262_145), { status: 200 }) }],
    });
    await expect(read(companyId, oversized.fetchImpl)).rejects.toMatchObject({ status: 503 });

    const network = upstream({
      companyId,
      entries: [{
        run,
        traceId,
        usage: () => { throw new Error("secret-key in a private network message"); },
      }],
    });
    const networkError = await read(companyId, network.fetchImpl).catch((caught: unknown) => caught);
    expect(networkError).toMatchObject({ status: 503 });
    expect(String((networkError as Error).message)).not.toContain("secret-key");
  });

  it("samples the 30 newest runs and never looks up more than three at once", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    const issueId = await makeIssue(companyId);
    const runs: StoredRun[] = [];
    for (let index = 0; index < 32; index += 1) {
      runs.push(await makeRun(companyId, agentId, issueId, {
        finishedAt: new Date(NOW.getTime() - (31 - index) * 60_000),
      }));
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const harness = upstream({
      companyId,
      entries: runs.map((run, index) => ({ run, traceId: (index + 1).toString(16).padStart(32, "0") })),
      beforeRespond: () => gate,
    });

    const pending = read(companyId, harness.fetchImpl);
    await vi.waitFor(() => expect(harness.active()).toBe(3));
    release();
    const stats = await pending;

    expect(stats.window.runs).toBe(30);
    expect(harness.peak()).toBe(3);
    // The two oldest pins fall outside the most-recent window.
    expect(harness.requestedRunIds).not.toContain(runs[0]!.id);
    expect(harness.requestedRunIds).not.toContain(runs[1]!.id);
    expect(harness.requestedRunIds).toContain(runs[31]!.id);
  });

  it("reads nothing when the deployment is unconfigured, unsafe, or another company", async () => {
    const companyId = await makeCompany();
    const agentId = await makeAgent(companyId);
    await makeRun(companyId, agentId, await makeIssue(companyId));

    const fetchImpl = vi.fn(() => page([]));
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{ ...envFor(companyId), PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" }, companyId],
      [{ ...envFor(companyId), PAPERCLIP_M2_LANGFUSE_URL: "http://langfuse.example.test" }, companyId],
      [{ ...envFor(companyId), PAPERCLIP_M2_LANGFUSE_URL: "https://langfuse.example.test/prefix" }, companyId],
      [envFor(companyId), "123e4567-e89b-42d3-a456-426614174000"],
    ];

    for (const [env, target] of cases) {
      await expect(readM2CookbookStats(
        db,
        { companyId: target, recipeId: RECIPE, version: VERSION },
        { env, fetch: fetchImpl as unknown as typeof fetch, now: () => NOW },
      )).rejects.toMatchObject({ status: 503 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects an invalid company or recipe pin before any query", async () => {
    const companyId = await makeCompany();
    const fetchImpl = vi.fn(() => page([]));
    const cases: Array<[unknown, unknown, unknown]> = [
      [companyId, RECIPE, 0],
      [companyId, RECIPE, -4],
      [companyId, RECIPE, 1.5],
      [companyId, " escrow-feedback", VERSION],
      [companyId, "", VERSION],
      [companyId, "escrow feedback", VERSION],
      ["", RECIPE, VERSION],
    ];

    for (const [company, recipeId, version] of cases) {
      await expect(readM2CookbookStats(
        db,
        { companyId: company as string, recipeId: recipeId as string, version: version as number },
        { env: envFor(companyId), fetch: fetchImpl as unknown as typeof fetch, now: () => NOW },
      )).rejects.toMatchObject({ status: 422 });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns empty stats without a lookup when the company has no finished pin", async () => {
    const companyId = await makeCompany();
    const fetchImpl = vi.fn(() => page([]));

    const stats = await readM2CookbookStats(
      db,
      { companyId, recipeId: RECIPE, version: VERSION },
      { env: envFor(companyId), fetch: fetchImpl as unknown as typeof fetch, now: () => NOW },
    );

    expect(stats).toEqual({
      costPerAcceptedCents: null,
      accepted: 0,
      firstPass: null,
      asOf: NOW.toISOString(),
      source: "Langfuse",
      window: { runs: 0 },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
