import { describe, expect, it, vi } from "vitest";
import {
  createM2LangfuseCases,
  validateM2LangfuseCaseConfiguration,
  type M2CaseDeliveryItem,
} from "./m2-langfuse-case.js";

const origin = "https://langfuse.example.test";
const companyId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const caseId = "a".repeat(64);
const recipeId = "escrow-review";
const datasetName = `paperclip-cases/${recipeId}`;
const issueKey = "ISS-1";
const runNumber = 7;
const recipeVersion = 3;
const title = "Review the escrow release";
const description = "Check the release conditions and the note.";
const outputRef = `/api/heartbeat-runs/${runId}`;
const env = {
  PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
  PAPERCLIP_M2_LANGFUSE_URL: origin,
  PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "public-key",
  PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "secret-key",
} satisfies NodeJS.ProcessEnv;

function delivery(overrides: Partial<M2CaseDeliveryItem> = {}): M2CaseDeliveryItem {
  return {
    id: caseId,
    companyId,
    datasetName,
    runId,
    issueKey,
    runNumber,
    recipeId,
    recipeVersion,
    input: { title, description },
    outputRef,
    note: null,
    ...overrides,
  };
}

function expectedMetadata(note?: string) {
  return {
    companyId,
    runId,
    issueKey,
    runNumber,
    recipeId,
    recipeVersion,
    outputRef,
    ...(note ? { note } : {}),
  };
}

function storedItem(overrides: Record<string, unknown> = {}) {
  return {
    id: caseId,
    status: "ACTIVE",
    input: { title, description },
    expectedOutput: null,
    metadata: expectedMetadata(),
    sourceTraceId: null,
    sourceObservationId: null,
    datasetId: "dataset-1",
    datasetName,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    version: "2026-12-04T10:00:00.000Z",
    mediaReferences: [],
    ...overrides,
  };
}

function notFound() {
  return new Response(null, { status: 404 });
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

describe("M2 Langfuse cases", () => {
  it("writes the exact task snapshot to the pinned dataset after proving the id is unused", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? notFound()
      : Response.json(storedItem(), { status: 200 }));
    const transport = createM2LangfuseCases(env, fetchImpl);

    await expect(transport.deliverCase(delivery())).resolves.toBeUndefined();

    expect(calls).toHaveLength(2);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.url).toBe(`${origin}/api/public/dataset-items/${caseId}`);
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("public-key:secret-key").toString("base64")}`,
      accept: "application/json",
    });

    expect(calls[1]!.url).toBe(`${origin}/api/public/dataset-items`);
    expect(calls[1]!.init.method).toBe("POST");
    expect(calls[1]!.init.redirect).toBe("error");
    expect(calls[1]!.init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from("public-key:secret-key").toString("base64")}`,
      "content-type": "application/json",
    });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({
      id: caseId,
      datasetName,
      input: { title, description },
      metadata: expectedMetadata(),
    });
    const sent = String(calls[1]!.init.body);
    expect(sent).not.toContain("expectedOutput");
    expect(sent).not.toContain("sourceTraceId");
    expect(sent).not.toContain("sourceObservationId");
    expect(calls.every((call) => new URL(call.url).pathname.startsWith("/api/public/dataset-items"))).toBe(true);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.init.signal).toBe(calls[0]!.init.signal);
  });

  it("keeps the operator note out of the input and trims it into metadata", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? notFound()
      : Response.json(storedItem({ metadata: expectedMetadata("Check the source.") }), { status: 200 }));

    await createM2LangfuseCases(env, fetchImpl).deliverCase(delivery({ note: "  Check the source.\n" }));

    const payload = JSON.parse(String(calls[1]!.init.body)) as Record<string, unknown>;
    expect(payload.input).toEqual({ title, description });
    expect(payload.metadata).toEqual(expectedMetadata("Check the source."));
  });

  it("returns without posting when the stored item already matches, whatever its key order", async () => {
    const reordered = Object.fromEntries(Object.entries(expectedMetadata()).reverse());
    const { fetchImpl, calls } = harness(() => Response.json(storedItem({ metadata: reordered }), { status: 200 }));

    await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery())).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a different input title", { input: { title: "Another task", description } }],
    ["a different input description", { input: { title, description: null } }],
    ["an extra metadata field", { metadata: { ...expectedMetadata(), unexpected: true } }],
    ["a missing metadata field", { metadata: { runId, issueKey } }],
    ["a different dataset", { datasetName: "paperclip-cases/another-recipe" }],
    ["a different stored id", { id: "b".repeat(64) }],
    ["an expected output", { expectedOutput: "An unreviewed answer" }],
    ["an archived status", { status: "ARCHIVED" }],
  ])("never overwrites a stored item with %s", async (_name, overrides) => {
    const { fetchImpl, calls } = harness(() => Response.json(storedItem(overrides), { status: 200 }));

    await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe("GET");
  });

  it.each([
    ["a different id", { id: "b".repeat(64) }],
    ["a different dataset", { datasetName: "paperclip-cases/another-recipe" }],
    ["a different input", { input: { title: "Another task", description } }],
    ["different metadata", { metadata: { ...expectedMetadata(), note: "unexpected" } }],
    ["an expected output", { expectedOutput: "An unreviewed answer" }],
    ["an archived status", { status: "ARCHIVED" }],
  ])("does not accept a POST acknowledgement with %s", async (_name, overrides) => {
    const { fetchImpl } = harness((call) => call === 0
      ? notFound()
      : Response.json(storedItem(overrides), { status: 200 }));

    await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 502 });
  });

  it("refuses a POST acknowledgement that is not the created item", async () => {
    for (const acknowledgement of [
      () => new Response("not json", { status: 200 }),
      () => Response.json({ id: caseId }, { status: 200 }),
      () => Response.json(storedItem(), { status: 201 }),
    ]) {
      const { fetchImpl, calls } = harness((call) => call === 0 ? notFound() : acknowledgement());
      await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery()))
        .rejects.toMatchObject({ status: 502 });
      expect(calls).toHaveLength(2);
    }
  });

  it("queues when the pinned dataset has not been provisioned", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0 ? notFound() : notFound());

    await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 502 });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => new URL(call.url).pathname !== "/api/public/datasets")).toBe(true);
  });

  it("maps a failed item lookup or an unexpected status to a sanitized 502", async () => {
    for (const response of [
      () => new Response("private upstream body", { status: 500 }),
      () => Response.json({ id: caseId }, { status: 403 }),
      () => Response.json([], { status: 200 }),
      () => new Response("not json", { status: 200 }),
    ]) {
      const { fetchImpl, calls } = harness(() => response());
      const error = await createM2LangfuseCases(env, fetchImpl).deliverCase(delivery())
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ status: 502 });
      expect(String((error as Error).message)).not.toContain("private upstream body");
      expect(calls).toHaveLength(1);
    }
  });

  it("bounds every response body", async () => {
    const large = () => new Response("x".repeat(2_000_001), { status: 200 });

    const lookup = harness(() => large());
    await expect(createM2LangfuseCases(env, lookup.fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 502 });
    expect(lookup.calls).toHaveLength(1);

    const write = harness((call) => call === 0 ? notFound() : large());
    await expect(createM2LangfuseCases(env, write.fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 502 });
    expect(write.calls).toHaveLength(2);
  });

  it("bounds the request body before contacting the provider", async () => {
    const { fetchImpl, calls } = harness(() => notFound());
    const transport = createM2LangfuseCases(env, fetchImpl);

    await expect(transport.deliverCase(delivery({
      input: { title, description: "x".repeat(1_000_000) },
    }))).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });

  it("maps timeouts and network failures without leaking upstream detail", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const stalled = harness(() => { throw timeout; });
    await expect(createM2LangfuseCases(env, stalled.fetchImpl).deliverCase(delivery()))
      .rejects.toMatchObject({ status: 504, message: expect.not.stringContaining("timed out") });

    const broken = harness(() => { throw new Error("secret-key in a private network message"); });
    const error = await createM2LangfuseCases(env, broken.fetchImpl).deliverCase(delivery())
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 502 });
    expect(String((error as Error).message)).not.toContain("secret-key");
  });

  it("does not call Langfuse when operator configuration is missing, unsafe or for another company", async () => {
    const { fetchImpl, calls } = harness(() => notFound());
    const cases: Array<[NodeJS.ProcessEnv, M2CaseDeliveryItem]> = [
      [{ ...env, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: "" }, delivery()],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://langfuse.example.test" }, delivery()],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: `${origin}/prefix` }, delivery()],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_SECRET_KEY: " \n" }, delivery()],
      [{ ...env, PAPERCLIP_M2_LANGFUSE_URL: "not a url" }, delivery()],
      [env, delivery({ companyId: "33333333-3333-4333-8333-333333333333" })],
    ];

    for (const [configuration, target] of cases) {
      await expect(createM2LangfuseCases(configuration, fetchImpl).deliverCase(target))
        .rejects.toMatchObject({ status: 503 });
    }
    expect(calls).toHaveLength(0);
  });

  it("validates configuration without contacting Langfuse", () => {
    expect(() => validateM2LangfuseCaseConfiguration(env)).not.toThrow();
    expect(() => validateM2LangfuseCaseConfiguration({ ...env, PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: "" }))
      .toThrow(expect.objectContaining({ status: 503 }));
  });

  it("allows plain HTTP only for a loopback origin", async () => {
    const { fetchImpl, calls } = harness((call) => call === 0
      ? notFound()
      : Response.json(storedItem(), { status: 200 }));
    const transport = createM2LangfuseCases({ ...env, PAPERCLIP_M2_LANGFUSE_URL: "http://127.0.0.1:3300" }, fetchImpl);

    await expect(transport.deliverCase(delivery())).resolves.toBeUndefined();
    expect(new URL(calls[0]!.url).origin).toBe("http://127.0.0.1:3300");
  });

  it.each([
    ["a dataset that is not the pinned recipe dataset", { datasetName: "paperclip-cases/another-recipe" }],
    ["a dataset without the cases prefix", { datasetName: recipeId }],
    ["an output reference that is not this run", { outputRef: "https://example.test/run" }],
    ["an output reference for another run", { outputRef: `/api/heartbeat-runs/44444444-4444-4444-8444-444444444444` }],
    ["a zero run number", { runNumber: 0 }],
    ["a zero recipe version", { recipeVersion: 0 }],
    ["an empty title", { input: { title: "   ", description: null } }],
    ["a non-string description", { input: { title, description: 5 as unknown as string } }],
    ["an item id with a space", { id: "case 1" }],
    ["an item id with a path", { id: "../datasets" }],
    ["a current segment id", { id: "." }],
    ["a parent segment id", { id: ".." }],
    ["an item id that is too long", { id: "a".repeat(256) }],
    ["an empty recipe id", { recipeId: "" }],
    ["a blank note", { note: "   " }],
    ["an oversized note", { note: "a".repeat(4_001) }],
    ["a note with a control character", { note: "bad\u0000note" }],
  ])("rejects %s before any request", async (_name, overrides) => {
    const { fetchImpl, calls } = harness(() => notFound());

    await expect(createM2LangfuseCases(env, fetchImpl).deliverCase(delivery(overrides)))
      .rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
  });
});
