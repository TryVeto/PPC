import { describe, expect, it, vi } from "vitest";
import {
  createM2IssueScoreReader,
  validateM2IssueScoreConfiguration,
} from "./m2-langfuse-issue-score.js";

const origin = "https://langfuse.example.test";
const companyId = "company-1";
const traceId = "a".repeat(32);
const observationId = "obs-1";
const run = {
  id: "run-1",
  companyId,
  issueKey: "ISS-1",
  runNumber: 1,
  agentId: "agent-1",
};
const env = {
  PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
  PAPERCLIP_M2_LANGFUSE_URL: origin,
  PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
  PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
} satisfies NodeJS.ProcessEnv;

function observation(overrides: Record<string, unknown> = {}) {
  return {
    id: observationId,
    traceId,
    sessionId: run.issueKey,
    isRootObservation: true,
    startTime: "2026-12-03T11:00:00.000Z",
    environment: "production",
    metadata: {
      runNumber: run.runNumber,
      agentId: run.agentId,
      "attributes.paperclip.run.id": run.id,
      "attributes.paperclip.company.id": run.companyId,
    },
    ...overrides,
  };
}

type ScoreRow = {
  id: string;
  projectId?: string;
  name: string;
  source?: string;
  dataType: string;
  value: unknown;
  timestamp: string;
  environment?: string;
  createdAt?: string;
  updatedAt?: string;
  subject?: unknown;
};

function score(overrides: Partial<ScoreRow> = {}): ScoreRow {
  return {
    id: "score-1",
    projectId: "project-1",
    name: "paperclip.critic",
    source: "API",
    dataType: "NUMERIC",
    value: 7.5,
    timestamp: "2026-12-03T12:30:00.000Z",
    environment: "production",
    createdAt: "2026-12-03T12:30:00.000Z",
    updatedAt: "2026-12-03T12:30:00.000Z",
    subject: { kind: "trace", id: traceId },
    ...overrides,
  };
}

function page(data: unknown[], meta: Record<string, unknown> = {}) {
  return Response.json({ data, meta }, { status: 200 });
}

function harness(
  handler: (call: number, url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const requestInit = init ?? {};
    calls.push({ url, init: requestInit });
    return handler(calls.length - 1, url, requestInit);
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls, fn };
}

function happyHarness(scores: ScoreRow[]) {
  return harness((call) => call === 0 ? page([observation()]) : page(scores));
}

describe("M2 issue critic score reader", () => {
  it("reads the latest exact critic score from the run's own trace", async () => {
    const older = score({ id: "score-old", value: 5, timestamp: "2026-12-03T12:00:00.000Z" });
    const latest = score({ value: 8.5, timestamp: "2026-12-03T12:30:00.000Z" });
    const { fetchImpl, calls } = happyHarness([older, latest]);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    const result = await reader.readScore(run);

    expect(result).toEqual({ score: 8.5, scoreAsOf: new Date("2026-12-03T12:30:00.000Z") });

    const lookup = new URL(calls[0]!.url);
    expect(lookup.pathname).toBe("/api/public/v2/observations");
    expect(lookup.searchParams.get("sessionId")).toBe(run.issueKey);
    expect(lookup.searchParams.get("isRootObservation")).toBe("true");
    expect(lookup.searchParams.get("limit")).toBe("100");
    expect(JSON.parse(lookup.searchParams.get("filter")!)).toEqual([
      { type: "stringObject", column: "metadata", key: "attributes.paperclip.run.id", operator: "=", value: run.id },
      { type: "stringObject", column: "metadata", key: "attributes.paperclip.company.id", operator: "=", value: run.companyId },
    ]);

    const read = new URL(calls[1]!.url);
    expect(read.origin).toBe(origin);
    expect(read.pathname).toBe("/api/public/v3/scores");
    expect(read.searchParams.get("traceId")).toBe(traceId);
    expect(read.searchParams.get("name")).toBe("paperclip.critic");
    expect(read.searchParams.get("dataType")).toBe("NUMERIC");
    expect(read.searchParams.get("fields")).toBe("subject");
    expect(read.searchParams.get("limit")).toBe("100");
    expect(read.searchParams.get("cursor")).toBeNull();

    for (const call of calls) {
      expect(call.init.method).toBe("GET");
      expect(call.init.redirect).toBe("error");
      expect(call.init.body).toBeUndefined();
      expect(call.init.headers).toMatchObject({
        authorization: `Basic ${Buffer.from("public-key:secret-key").toString("base64")}`,
        accept: "application/json",
      });
    }
    expect(JSON.stringify(calls)).not.toContain("secret-key");
  });

  it("uses the configured exact critic score name instead of the default", async () => {
    const configured = { ...env, PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: "  acme.critic.quality  " };
    const { fetchImpl, calls } = happyHarness([score({ name: "acme.critic.quality" })]);

    const reader = createM2IssueScoreReader(configured, fetchImpl);
    await reader.readScore(run);

    expect(new URL(calls[1]!.url).searchParams.get("name")).toBe("acme.critic.quality");
  });

  it("does not accept a similarly named score when a critic name is configured", async () => {
    const configured = { ...env, PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: "acme.critic" };
    const { fetchImpl } = happyHarness([score({ name: "paperclip.critic" })]);

    const reader = createM2IssueScoreReader(configured, fetchImpl);
    await expect(reader.readScore(run)).resolves.toBeNull();
  });

  it("refuses the person verdict name and comma-widened names as the critic name", async () => {
    const { fetchImpl, calls } = harness(() => page([]));

    for (const name of ["paperclip.person_verdict", "paperclip.critic,paperclip.person_verdict", ","]) {
      const reader = createM2IssueScoreReader({ ...env, PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: name }, fetchImpl);
      await expect(reader.readScore(run), name).rejects.toMatchObject({ status: 503 });
      expect(() => validateM2IssueScoreConfiguration({
        ...env,
        PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: name,
      }), name).toThrowError(expect.objectContaining({ status: 503 }));
    }
    expect(calls).toHaveLength(0);
  });

  it("returns null when the run has no indexed trace yet", async () => {
    const { fetchImpl, calls } = harness(() => page([]));

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toBeNull();

    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe("/api/public/v2/observations");
  });

  it("reads the score after an earlier read found no indexed trace", async () => {
    // Langfuse indexes asynchronously. A read that lands before the trace does
    // not stick: the same reader must return the score on its next call.
    const phases: Array<() => Response> = [
      () => page([]),
      () => page([observation()]),
      () => page([score()]),
    ];
    const { fetchImpl, calls } = harness(() => phases.shift()!());

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toBeNull();
    await expect(reader.readScore(run)).resolves.toEqual({
      score: 7.5,
      scoreAsOf: new Date("2026-12-03T12:30:00.000Z"),
    });

    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/public/v2/observations",
      "/api/public/v2/observations",
      "/api/public/v3/scores",
    ]);
  });

  it("returns null when the trace has no critic score", async () => {
    const { fetchImpl, calls } = happyHarness([]);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toBeNull();

    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!.url).pathname).toBe("/api/public/v3/scores");
  });

  it("never treats person verdicts or unrelated subjects as the critic score", async () => {
    const rows = [
      score({ id: "person-verdict", dataType: "CATEGORICAL", value: "accepted" }),
      score({ id: "other-name", name: "paperclip.person_verdict" }),
      score({ id: "other-trace", subject: { kind: "trace", id: "b".repeat(32) } }),
      score({ id: "session-subject", subject: { kind: "session", id: run.issueKey } }),
      score({ id: "experiment-subject", subject: { kind: "experiment", id: "exp-1" } }),
      score({
        id: "observation-other-trace",
        subject: { kind: "observation", id: "eval-child", traceId: "c".repeat(32) },
      }),
      score({
        id: "root-with-contradictory-trace",
        subject: { kind: "observation", id: observationId, traceId: "d".repeat(32) },
      }),
      score({
        id: "observation-without-trace-not-root",
        subject: { kind: "observation", id: "eval-child" },
      }),
      score({ id: "no-subject", subject: null }),
    ];
    const { fetchImpl } = happyHarness(rows);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toBeNull();
  });

  it("accepts the exact root observation subject on the selected trace", async () => {
    const { fetchImpl } = happyHarness([score({
      subject: { kind: "observation", id: observationId, traceId },
      value: 6.25,
    })]);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toEqual({
      score: 6.25,
      scoreAsOf: new Date("2026-12-03T12:30:00.000Z"),
    });
  });

  it("accepts a critic score attached to the evaluator child observation on the selected trace", async () => {
    const { fetchImpl } = happyHarness([score({
      subject: { kind: "observation", id: "evaluator-child", traceId },
      value: 9.5,
    })]);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toMatchObject({ score: 9.5 });
  });

  it("accepts an observation subject without traceId only for the joined root", async () => {
    const { fetchImpl } = happyHarness([score({
      subject: { kind: "observation", id: observationId },
      value: 4.5,
    })]);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toMatchObject({ score: 4.5 });
  });

  it("keeps the inclusive 0 to 10 bounds", async () => {
    for (const value of [0, 10]) {
      const { fetchImpl } = happyHarness([score({ value })]);
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run)).resolves.toMatchObject({ score: value });
    }
  });

  it("picks the latest score by timestamp and breaks ties by the higher score id", async () => {
    const rows = [
      score({ id: "tie-a", value: 4, timestamp: "2026-12-03T12:00:00.000Z" }),
      score({ id: "tie-c", value: 6, timestamp: "2026-12-03T12:00:00.000Z" }),
      score({ id: "tie-b", value: 5, timestamp: "2026-12-03T12:00:00.000Z" }),
    ];
    const { fetchImpl } = happyHarness(rows);

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toMatchObject({ score: 6 });
  });

  it("pages scores with the cursor and takes the latest across pages", async () => {
    const { fetchImpl, calls } = harness((call) => {
      if (call === 0) return page([observation()]);
      if (call === 1) return page([score({ id: "page-1", value: 3 })], { cursor: "next-page" });
      return page([score({ id: "page-2", value: 9, timestamp: "2026-12-03T13:00:00.000Z" })]);
    });

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).resolves.toMatchObject({ score: 9 });

    expect(new URL(calls[2]!.url).searchParams.get("cursor")).toBe("next-page");
    expect(calls).toHaveLength(3);
  });

  it("fails closed on a repeated cursor instead of trusting a partial scan", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? page([observation()])
      : page([score()], { cursor: "same" }));

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).rejects.toMatchObject({ status: 502 });

    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.init.method === "GET")).toBe(true);
  });

  it("bounds the score scan and reports the limit instead of a cached-looking value", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? page([observation()])
      : page([score()], { cursor: `page-${call}` }));

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("scan limit"),
    });

    expect(calls).toHaveLength(11);
  });

  it("rejects a numeric score outside the 0 to 10 critic scale", async () => {
    for (const value of [10.0001, -0.1, 42]) {
      const { fetchImpl } = happyHarness([score({ value })]);
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run)).rejects.toMatchObject({ status: 502 });
    }
  });

  it("rejects a score whose value is not a finite JSON number", async () => {
    for (const value of ["7", true, null, { value: 7 }]) {
      const { fetchImpl } = happyHarness([score({ value })]);
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run)).rejects.toMatchObject({ status: 502 });
    }
  });

  it("rejects invalid, control or unparseable score timestamps", async () => {
    for (const timestamp of [
      "not a date",
      "2026-13-45T00:00:00.000Z",
      "2026-02-31T00:00:00.000Z",
      "2026-02-29T00:00:00+01:00",
      "2026-12-03T24:00:00Z",
      "2026-12-03T12:30:00.000Z\u0000",
      "2026-12-03 12:30:00",
      "1759494600000",
    ]) {
      const { fetchImpl } = happyHarness([score({ timestamp })]);
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run), timestamp).rejects.toMatchObject({ status: 502 });
    }
  });

  it("rejects control characters or malformed ids in score rows", async () => {
    for (const row of [
      score({ id: "score\u0000id" }),
      score({ id: "" }),
      score({ id: "score id" }),
    ]) {
      const { fetchImpl } = happyHarness([row]);
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run)).rejects.toMatchObject({ status: 502 });
    }
  });

  it("rejects a response that is not a bounded v3 score page", async () => {
    const bodies: Array<() => Response> = [
      () => Response.json({ data: "not-an-array", meta: {} }, { status: 200 }),
      () => Response.json({ meta: {} }, { status: 200 }),
      () => Response.json({ data: [score()] }, { status: 200 }),
      () => Response.json({ data: [score()], meta: [] }, { status: 200 }),
      () => Response.json({ data: Array.from({ length: 101 }, () => score()), meta: {} }, { status: 200 }),
      () => new Response("x".repeat(262_145), { status: 200 }),
      () => new Response("not json", { status: 200 }),
    ];

    for (const [index, body] of bodies.entries()) {
      const { fetchImpl } = harness((call) => call === 0 ? page([observation()]) : body());
      const reader = createM2IssueScoreReader(env, fetchImpl);
      await expect(reader.readScore(run), `case ${index}`).rejects.toMatchObject({ status: 502 });
    }
  });

  it("maps provider status and network failures to sanitized errors", async () => {
    const failing: Array<() => Response> = [
      () => new Response("private upstream body", { status: 500 }),
      () => new Response("private upstream body", { status: 401 }),
      () => new Response("private upstream body", { status: 404 }),
      () => new Response("private upstream body", { status: 403 }),
    ];
    for (const [index, first] of failing.entries()) {
      const { fetchImpl } = harness((call) => call === 0 ? page([observation()]) : first());
      const reader = createM2IssueScoreReader(env, fetchImpl);
      const error = await reader.readScore(run).catch((caught: unknown) => caught);
      expect(error, `case ${index}`).toMatchObject({ status: 502 });
      expect(String((error as Error).message), `case ${index}`).not.toContain("private upstream body");
    }

    const { fetchImpl } = harness(() => { throw new Error("secret-key in a private network message"); });
    const reader = createM2IssueScoreReader(env, fetchImpl);
    const error = await reader.readScore(run).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 502 });
    expect(String((error as Error).message)).not.toContain("secret-key");
  });

  it("keeps trace lookup failures distinct from a missing trace", async () => {
    const failing = [
      () => new Response("private upstream body", { status: 500 }),
      () => new Response("not json", { status: 200 }),
      () => page([], { cursor: "obs-repeat" }),
    ];
    for (const response of failing) {
      const { fetchImpl, calls } = harness(response);
      await expect(createM2IssueScoreReader(env, fetchImpl).readScore(run))
        .rejects.toMatchObject({ status: 502 });
      expect(calls.every(call => new URL(call.url).pathname === "/api/public/v2/observations")).toBe(true);
    }
  });

  it("maps a stalled request to 504", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { fetchImpl } = harness(() => { throw timeout; });

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await expect(reader.readScore(run)).rejects.toMatchObject({ status: 504 });
  });

  it("applies one deadline to the trace lookup and every score page", async () => {
    const { fetchImpl, calls } = harness((call) => {
      if (call === 0) return page([], { cursor: "obs-page-2" });
      if (call === 1) return page([observation()]);
      if (call === 2) return page([score()], { cursor: "score-page-2" });
      return page([score({ id: "score-2" })]);
    });

    const reader = createM2IssueScoreReader(env, fetchImpl);
    await reader.readScore(run);

    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    for (const call of calls) expect(call.init.signal).toBe(calls[0]!.init.signal);
  });

  it("does not call Langfuse when configuration is missing, unsafe, or for another company", async () => {
    const { fetchImpl, calls } = harness(() => page([]));
    const cases: Array<[NodeJS.ProcessEnv, typeof run]> = [
      [{ ...env, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://langfuse.example.test" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: `${origin}/prefix` }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "not a url" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: "critic\u0000name" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: "x".repeat(201) }, run],
      [env, { ...run, companyId: "company-2" }],
    ];

    for (const [configuration, targetRun] of cases) {
      const reader = createM2IssueScoreReader(configuration, fetchImpl);
      await expect(reader.readScore(targetRun)).rejects.toMatchObject({ status: 503 });
    }
    expect(calls).toHaveLength(0);
  });

  it("validates its configuration without contacting Langfuse", () => {
    expect(() => validateM2IssueScoreConfiguration(env)).not.toThrow();
    expect(() => validateM2IssueScoreConfiguration({
      ...env,
      PAPERCLIP_M2_LANGFUSE_CRITIC_SCORE_NAME: "critic\nname",
    })).toThrowError(expect.objectContaining({ status: 503 }));
    expect(() => validateM2IssueScoreConfiguration({
      ...env,
      PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "   ",
    })).toThrowError(expect.objectContaining({ status: 503 }));
  });

  it("rejects an invalid run identity before any request", async () => {
    const { fetchImpl, calls } = harness(() => page([]));
    const reader = createM2IssueScoreReader(env, fetchImpl);

    await expect(reader.readScore({ ...run, runNumber: 0 })).rejects.toMatchObject({ status: 422 });
    await expect(reader.readScore({ ...run, issueKey: " " })).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });

  it("allows plain HTTP only for a loopback origin", async () => {
    const { fetchImpl, calls } = happyHarness([score()]);
    const reader = createM2IssueScoreReader({ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://127.0.0.1:3300" }, fetchImpl);

    await expect(reader.readScore(run)).resolves.toMatchObject({ score: 7.5 });
    expect(new URL(calls[0]!.url).origin).toBe("http://127.0.0.1:3300");
  });
});
