import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createM2LangfuseVerdicts } from "./m2-langfuse-verdict.js";

const origin = "https://langfuse.example.test";
const companyId = "company-1";
const run = {
  id: "run-1",
  companyId,
  issueKey: "ISS-1",
  runNumber: 1,
  agentId: "agent-1",
};
const actorId = "user-1";
const decidedAt = "2026-12-03T12:00:00.000Z";
const env = {
  PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
  PAPERCLIP_M2_LANGFUSE_URL: origin,
  PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
  PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
} satisfies NodeJS.ProcessEnv;

type ObservationRow = {
  id: string;
  traceId: string;
  sessionId: string;
  isRootObservation?: boolean;
  parentObservationId?: string | null;
  startTime: string;
  environment?: string;
  metadata: Record<string, unknown>;
};

function observation(overrides: Partial<ObservationRow> = {}): ObservationRow {
  return {
    id: "obs-1",
    traceId: "a".repeat(32),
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

function scoreBody(calls: Array<{ url: string; init: RequestInit }>, index: number) {
  expect(calls[index]!.url).toBe(`${origin}/api/public/scores`);
  return JSON.parse(String(calls[index]!.init.body)) as unknown[];
}

function expectedScoreId(note: string | undefined, traceId: string) {
  return createHash("sha256")
    .update(JSON.stringify({
      runId: run.id,
      actorId,
      decidedAt,
      value: "accepted",
      note: note ?? null,
      traceId,
    }))
    .digest("hex");
}

describe("M2 person verdicts", () => {
  it("posts one categorical trace score with the exact join, environment and deterministic identity", async () => {
    const traceId = observation().traceId;
    const { fetchImpl, calls } = harness((call) => {
      if (call === 0) return page([observation()]);
      return Response.json({ message: "Accepted" }, { status: 202 });
    });
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", note: "  Looks right  ", decidedAt }, actorId))
      .resolves.toEqual({ scoreId: expectedScoreId("Looks right", traceId), traceId, issueKey: run.issueKey, runNumber: run.runNumber });

    const read = new URL(calls[0]!.url);
    expect(read.origin).toBe(origin);
    expect(read.pathname).toBe("/api/public/v2/observations");
    expect(read.searchParams.get("sessionId")).toBe(run.issueKey);
    expect(read.searchParams.get("isRootObservation")).toBe("true");
    expect(JSON.parse(read.searchParams.get("filter")!)).toEqual([
      { type: "stringObject", column: "metadata", key: "attributes.paperclip.run.id", operator: "=", value: run.id },
      { type: "stringObject", column: "metadata", key: "attributes.paperclip.company.id", operator: "=", value: run.companyId },
    ]);
    expect(read.searchParams.get("fields")).toBe("basic,metadata,trace_context");
    expect(read.searchParams.get("limit")).toBe("100");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("public-key:secret-key").toString("base64")}`,
      accept: "application/json",
    });

    expect(scoreBody(calls, 1)).toEqual([{
      id: expectedScoreId("Looks right", traceId),
      traceId,
      name: "paperclip.person_verdict",
      value: "accepted",
      dataType: "CATEGORICAL",
      comment: "Looks right",
      metadata: { source: "person" },
      timestamp: decidedAt,
      environment: "production",
    }]);
    expect(calls[1]!.init.method).toBe("POST");
    expect(calls[1]!.init.redirect).toBe("error");
    expect(calls[1]!.init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("public-key:secret-key").toString("base64")}`,
      "content-type": "application/json",
    });
    const sent = JSON.stringify(scoreBody(calls, 1));
    expect(sent).not.toContain("sessionId");
    expect(sent).not.toContain("observationId");
    expect(sent).not.toContain("secret-key");
  });

  it("retries with the same score id, timestamp and payload", async () => {
    const { fetchImpl, calls } = harness((call) => call % 2 === 0
      ? page([observation()])
      : Response.json({ message: "Accepted" }, { status: 202 }));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);
    const decision = { value: "accepted" as const, note: "Keep", decidedAt };

    const first = await writer.write(run, decision, actorId);
    const second = await writer.write(run, decision, actorId);

    expect(second).toEqual(first);
    expect(scoreBody(calls, 1)).toEqual(scoreBody(calls, 3));
  });

  it("pages with the cursor, ignores children and other runs, and takes the latest stable root", async () => {
    const older = observation({ id: "obs-old", traceId: "b".repeat(32), startTime: "2026-12-03T10:00:00.000Z" });
    const child = observation({
      id: "obs-child",
      traceId: "c".repeat(32),
      isRootObservation: false,
      parentObservationId: "obs-parent",
      startTime: "2026-12-03T14:00:00.000Z",
    });
    const imported = observation({
      id: "obs-imported",
      traceId: "d".repeat(32),
      startTime: "2026-12-03T15:00:00.000Z",
      metadata: {
        runNumber: run.runNumber,
        agentId: run.agentId,
        "attributes.paperclip.run.id": "run-from-another-deployment",
        "attributes.paperclip.company.id": run.companyId,
      },
    });
    const tiedA = observation({ id: "obs-tie-a", traceId: "e".repeat(32), startTime: "2026-12-03T13:00:00.000Z" });
    const tiedB = observation({ id: "obs-tie-b", traceId: "f".repeat(32), startTime: "2026-12-03T13:00:00.000Z" });
    const { fetchImpl, calls } = harness((call) => {
      if (call === 0) return page([older, child, imported], { cursor: "page-2" });
      if (call === 1) return page([tiedA, tiedB], {});
      return Response.json({ message: "Accepted" }, { status: 202 });
    });
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    const receipt = await writer.write(run, { value: "sent_back", note: "Please revise", decidedAt }, actorId);

    expect(receipt.traceId).toBe(tiedB.traceId);
    expect(new URL(calls[1]!.url).searchParams.get("cursor")).toBe("page-2");
    expect(scoreBody(calls, 2)[0]).toMatchObject({ traceId: tiedB.traceId, value: "sent_back", comment: "Please revise" });
  });

  it("fails closed on repeated cursors instead of treating a partial scan as exhaustive", async () => {
    const { fetchImpl, calls } = harness(() => page([observation({ metadata: { ...observation().metadata, runNumber: 99 } })], { cursor: "same" }));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => new URL(call.url).pathname === "/api/public/v2/observations")).toBe(true);
  });

  it("does not use a same-session root with a stale run or company attribute", async () => {
    const stale = observation({
      metadata: {
        runNumber: run.runNumber,
        agentId: run.agentId,
        "attributes.paperclip.run.id": "run-0",
        "attributes.paperclip.company.id": run.companyId,
      },
    });
    const otherCompany = observation({
      id: "obs-other-company",
      metadata: {
        runNumber: run.runNumber,
        agentId: run.agentId,
        "attributes.paperclip.run.id": run.id,
        "attributes.paperclip.company.id": "company-2",
      },
    });
    const { fetchImpl, calls } = harness(() => page([stale, otherCompany]));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });

  it("never falls back to a child observation with the matching join", async () => {
    const child = observation({
      isRootObservation: false,
      parentObservationId: "obs-parent",
      startTime: "2026-12-03T15:00:00.000Z",
    });
    const { fetchImpl, calls } = harness(() => page([child]));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });

  it("does not infer a root from missing hierarchy metadata", async () => {
    const { fetchImpl, calls } = harness(() => page([observation({ isRootObservation: undefined })]));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
  });

  it("applies one deadline to the entire lookup and write", async () => {
    const { fetchImpl, calls } = harness((call) => {
      if (call === 0) return page([], { cursor: "page-2" });
      if (call === 1) return page([observation()]);
      return Response.json({ message: "Accepted" }, { status: 202 });
    });
    await createM2LangfuseVerdicts(env, fetchImpl).write(run, { value: "accepted", decidedAt }, actorId);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    for (const call of calls) expect(call.init.signal).toBe(calls[0]!.init.signal);
  });

  it("accepts a score only with an exact 202 acceptance body", async () => {
    for (const acknowledgement of [
      () => Response.json({}, { status: 202 }),
      () => Response.json({ message: "accepted" }, { status: 202 }),
      () => new Response("Accepted", { status: 202 }),
      () => Response.json({ accepted: 0, rejected: 1, errors: ["private upstream body"] }, { status: 207 }),
    ]) {
      const { fetchImpl } = harness((call) => call === 0
        ? page([observation()])
        : acknowledgement());
      const writer = createM2LangfuseVerdicts(env, fetchImpl);
      await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
        .rejects.toMatchObject({ status: 502 });
    }
  });

  it("does not write even after finding a match when the scan exhausts its page bound", async () => {
    const { fetchImpl, calls } = harness((call) => page(call === 0 ? [observation()] : [], { cursor: `page-${call + 1}` }));
    await expect(createM2LangfuseVerdicts(env, fetchImpl).write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 503, message: expect.stringContaining("lookup exceeded") });
    expect(calls).toHaveLength(20);
    expect(calls.every(({ init }) => init.method === "GET")).toBe(true);
  });

  it("does not take the score environment from arbitrary trace metadata", async () => {
    const row = observation({ environment: undefined, metadata: { ...observation().metadata, environment: "untrusted" } });
    const { fetchImpl, calls } = harness((call) => call === 0
      ? page([row])
      : Response.json({ message: "Accepted" }, { status: 202 }));
    await createM2LangfuseVerdicts(env, fetchImpl).write(run, { value: "accepted", decidedAt }, actorId);
    expect(scoreBody(calls, 1)[0]).not.toHaveProperty("environment");
  });

  it("requires sent_back notes to be nonempty after trimming and bounds every note", async () => {
    const { fetchImpl, calls } = harness(() => page([observation()]));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "sent_back", note: "   ", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 422 });
    await expect(writer.write(run, { value: "accepted", note: "x".repeat(4001), decidedAt }, actorId))
      .rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });

  it("does not call Langfuse when operator configuration is missing or unsafe", async () => {
    const { fetchImpl, calls } = harness(() => page([]));
    const cases: Array<[NodeJS.ProcessEnv, typeof run]> = [
      [{ ...env, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://langfuse.example.test" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: `${origin}/prefix` }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: " \n" }, run],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "not a url" }, run],
      [env, { ...run, companyId: "company-2" }],
    ];

    for (const [configuration, targetRun] of cases) {
      const writer = createM2LangfuseVerdicts(configuration, fetchImpl);
      await expect(writer.write(targetRun, { value: "accepted", decidedAt }, actorId))
        .rejects.toMatchObject({ status: 503 });
    }
    expect(calls).toHaveLength(0);
  });

  it("allows plain HTTP only for a loopback origin", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? page([observation()])
      : Response.json({ message: "Accepted" }, { status: 202 }));
    const writer = createM2LangfuseVerdicts({ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://127.0.0.1:3300" }, fetchImpl);

    const receipt = await writer.write(run, { value: "accepted", decidedAt }, actorId);

    expect(receipt.traceId).toBe(observation().traceId);
    expect(new URL(calls[0]!.url).origin).toBe("http://127.0.0.1:3300");
  });

  it("maps upstream status, payload and network failures to sanitized errors", async () => {
    const failing: Array<() => Response | Promise<Response>> = [
      () => new Response("private upstream body", { status: 500 }),
      () => new Response("not json", { status: 200 }),
      () => Response.json({ data: "not-an-array" }, { status: 200 }),
      () => Response.json({ message: "Partial" }, { status: 207 }),
      () => Response.json({ message: "Accepted" }, { status: 202 }),
    ];
    for (const [index, first] of failing.entries()) {
      const { fetchImpl } = harness((call) => {
        if (call === 0) return first();
        return Response.json({ message: "Accepted" }, { status: 202 });
      });
      const writer = createM2LangfuseVerdicts(env, fetchImpl);
      const error = await writer.write(run, { value: "accepted", decidedAt }, actorId).catch((caught: unknown) => caught);
      expect(error, `case ${index}`).toMatchObject({ status: 502 });
      expect(String((error as Error).message), `case ${index}`).not.toContain("private upstream body");
    }

    const { fetchImpl } = harness(() => { throw new Error("secret-key in a private network message"); });
    const writer = createM2LangfuseVerdicts(env, fetchImpl);
    const error = await writer.write(run, { value: "accepted", decidedAt }, actorId).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 502 });
    expect(String((error as Error).message)).not.toContain("secret-key");
  });

  it("maps a stalled request or body to 504", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { fetchImpl } = harness(() => { throw timeout; });
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 504, message: expect.not.stringContaining("timed out") });
  });

  it("bounds the observations response body", async () => {
    const { fetchImpl } = harness(() => new Response("x".repeat(2_000_001), { status: 200 }));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write(run, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 502 });
  });

  it("rejects invalid run, actor and decision timestamps before any request", async () => {
    const { fetchImpl, calls } = harness(() => page([]));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);

    await expect(writer.write({ ...run, runNumber: 0 }, { value: "accepted", decidedAt }, actorId))
      .rejects.toMatchObject({ status: 422 });
    await expect(writer.write(run, { value: "accepted", decidedAt: "not a date" }, actorId))
      .rejects.toMatchObject({ status: 422 });
    await expect(writer.write(run, { value: "accepted", decidedAt }, "   "))
      .rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });

  it("lets the worker post a pinned target without another trace lookup", async () => {
    const { fetchImpl, calls } = harness(() => Response.json({ message: "Accepted" }, { status: 202 }));
    const writer = createM2LangfuseVerdicts(env, fetchImpl);
    const target = { traceId: "a".repeat(32), scoreId: "b".repeat(64), environment: "production" };

    await expect(writer.postScore(run, { value: "sent_back", note: "Revise", decidedAt }, actorId, target))
      .resolves.toEqual({ scoreId: target.scoreId, traceId: target.traceId, issueKey: run.issueKey, runNumber: run.runNumber });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${origin}/api/public/scores`);
    expect(scoreBody(calls, 0)[0]).toMatchObject({
      id: target.scoreId,
      traceId: target.traceId,
      value: "sent_back",
      comment: "Revise",
      timestamp: decidedAt,
      environment: "production",
    });
  });
});
