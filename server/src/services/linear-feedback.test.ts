import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { captureException } from "../sentry.js";
import { linearFeedbackService } from "./linear-feedback.js";

vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../sentry.js", () => ({
  captureException: vi.fn(),
  LINEAR_FEEDBACK_DEFERRED_FINGERPRINT: "linear-feedback-filing-deferred",
}));

function fakeDb(name = "Sebastian"): Db {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: async () => [{ name, email: "s@example.com" }],
  };
  return chain as unknown as Db;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("linearFeedbackService", () => {
  let dir: string;
  const env = { ...process.env };

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(path.join(os.tmpdir(), "pc-feedback-"));
    process.env.PAPERCLIP_FEEDBACK_DIR = dir;
    delete process.env.PAPERCLIP_FEEDBACK_LINEAR_TEAM_ID;
    delete process.env.PAPERCLIP_FEEDBACK_LINEAR_PROJECT_ID;
    delete process.env.PAPERCLIP_FEEDBACK_LINEAR_LABEL_ID;
  });

  afterEach(async () => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("saves locally and says so when no Linear key is set", async () => {
    delete process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY;
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const feedback = {
        body: "Sidebar flickers",
        pageUrl: "https://paperclip.example/issues",
        attachments: [],
        userId: "u1",
      };
      const result = await linearFeedbackService(fakeDb()).submit(feedback);
      expect(result.status).toBe("saved");
      const [entry] = await readdir(dir);
      const saved = JSON.parse(await readFile(path.join(dir, entry!, "feedback.json"), "utf8"));
      expect(saved.body).toBe("Sidebar flickers");
      expect(saved.reporter).toBe("Sebastian");
      expect(saved.linear).toBeUndefined();
      // Separate service callers share the same per-process diagnostic bound.
      expect((await linearFeedbackService(fakeDb()).submit(feedback)).status).toBe("saved");
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { event: "linear_feedback_filing_deferred", cause: "credential_missing" },
        "Feedback saved locally; Linear filing deferred",
      );
      expect(captureException).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sentryFingerprint: ["linear-feedback-filing-deferred", "credential_missing"],
      }));
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("reports only allowlisted causes when Linear rejects filing, bounded per cause", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_private_fixture";
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const privateText = "private note owner@example.com lin_private_fixture /private/feedback/file.png";
    const fetch = vi.fn(async () => json({ errors: [{ message: privateText }] }, 429))
      .mockResolvedValueOnce(json({ errors: [{ message: privateText }] }, 429))
      .mockResolvedValueOnce(json({ errors: [{ message: privateText }] }, 401));
    vi.stubGlobal("fetch", fetch);

    const service = linearFeedbackService(fakeDb());
    const feedback = { body: privateText, pageUrl: "https://paperclip.example/private", attachments: [], userId: "u1" };
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await service.submit(feedback)).toMatchObject({ status: "saved" });
    }
    expect(await readdir(dir)).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(logger.warn).mock.calls.map(([fields]) => fields)).toEqual([
      { event: "linear_feedback_filing_deferred", cause: "provider_rate_limited" },
      { event: "linear_feedback_filing_deferred", cause: "credential_rejected" },
    ]);
    expect(vi.mocked(captureException).mock.calls.map(([error]) => error)).toMatchObject([
      { sentryFingerprint: ["linear-feedback-filing-deferred", "provider_rate_limited"], stack: undefined },
      { sentryFingerprint: ["linear-feedback-filing-deferred", "credential_rejected"], stack: undefined },
    ]);
    const diagnosticText = vi.mocked(captureException).mock.calls.map(([error]) => `${String(error)} ${JSON.stringify(error)}`).join(" ");
    for (const secret of ["private note", "owner@example.com", "lin_private_fixture", "/private/feedback", feedback.pageUrl]) {
      expect(diagnosticText).not.toContain(secret);
    }

    clock.mockReturnValue(10 * 60_000 + 1_000);
    expect((await service.submit(feedback)).status).toBe("saved");
    expect(captureException).toHaveBeenCalledTimes(3);
  });

  it("reports a provider timeout while preserving the saved receipt", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_test";
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(
      new DOMException("Timeout while requesting https://example.test/private/path", "TimeoutError"),
    ));
    const result = await linearFeedbackService(fakeDb()).submit({ body: "Timeout fixture", pageUrl: "", attachments: [], userId: "u1" });
    expect(result.status).toBe("saved");
    const [entry] = await readdir(dir);
    const saved = JSON.parse(await readFile(path.join(dir, entry!, "feedback.json"), "utf8"));
    expect(saved).toMatchObject({ id: result.id, body: "Timeout fixture" });
    expect(saved.linear).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      { event: "linear_feedback_filing_deferred", cause: "provider_timeout" },
      "Feedback saved locally; Linear filing deferred",
    );
  });

  it("uploads attachments and files the issue in Linear", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_test";
    const calls: { url: string; body?: string; headers?: Record<string, string> }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: typeof init.body === "string" ? init.body : undefined, headers: init.headers as Record<string, string> });
      if (url === "https://upload.example/put") return new Response(null, { status: 200 });
      const { query } = JSON.parse(init.body as string) as { query: string };
      if (query.includes("fileUpload")) {
        return json({ data: { fileUpload: { success: true, uploadFile: { uploadUrl: "https://upload.example/put", assetUrl: "https://assets.example/shot.png", headers: [{ key: "x-amz-acl", value: "private" }] } } } });
      }
      return json({ data: { issueCreate: { success: true, issue: { identifier: "WIN-42", url: "https://linear.app/x/issue/WIN-42" } } } });
    }));

    const result = await linearFeedbackService(fakeDb()).submit({
      body: "**Board** won't scroll\n\nSteps: open it",
      pageUrl: "https://paperclip.example/board",
      pageTitle: "Board",
      viewport: "1440x900",
      attachments: [{ name: "shot.png", contentType: "image/png", dataBase64: Buffer.from("png").toString("base64") }],
      userId: "u1",
    });

    expect(result).toMatchObject({ status: "filed", identifier: "WIN-42" });
    expect(calls[0]!.headers?.authorization).toBe("lin_test");
    expect(calls[1]!.url).toBe("https://upload.example/put");
    expect(calls[1]!.headers?.["x-amz-acl"]).toBe("private");
    const input = JSON.parse(calls[2]!.body!).variables.input;
    expect(input.title).toBe("Board won't scroll");
    expect(input.projectId).toBe("5bcba62c-0efd-4369-bf2c-9c7135d81eb9");
    expect(input.labelIds).toBeUndefined();
    expect(input.description).toContain("![shot.png](https://assets.example/shot.png)");
    expect(input.description).toContain("[Board](https://paperclip.example/board)");
    expect(input.description).toContain("**From:** Sebastian");
  });

  it("uses the configured team, project, and label for a new report and a saved retry", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_test";
    process.env.PAPERCLIP_FEEDBACK_LINEAR_TEAM_ID = "22163b7d-d002-4b85-99b2-6d9f96d3ee02";
    process.env.PAPERCLIP_FEEDBACK_LINEAR_PROJECT_ID = "b3c12ec1-e61e-4c88-9cfe-30fbffb2ae39";
    process.env.PAPERCLIP_FEEDBACK_LINEAR_LABEL_ID = " b2b4a106-7083-4ab9-bfbc-9e9854745712 ";
    const issue = { identifier: "ORG-42", url: "https://linear.app/example/issue/ORG-42" };
    const createIssue = vi.fn(async (_url: string, _init: RequestInit) =>
      json({ data: { issueCreate: { success: true, issue } } }),
    ).mockResolvedValueOnce(json({ errors: [{ message: "Temporarily unavailable" }] }, 503));
    vi.stubGlobal("fetch", createIssue);

    const service = linearFeedbackService(fakeDb("Test Reporter"));
    const feedback = { pageUrl: "", attachments: [], userId: "u1" };
    const saved = await service.submit({ ...feedback, body: "Calendar view flickers" });
    expect(saved.status).toBe("saved");
    const [pendingDir] = await readdir(dir);

    const filed = await service.submit({ ...feedback, body: "Calendar view loses focus" });
    expect(filed.status).toBe("filed");
    await vi.waitFor(async () => {
      const pending = JSON.parse(await readFile(path.join(dir, pendingDir!, "feedback.json"), "utf8"));
      expect(pending.linear).toMatchObject(issue);
      expect(pending.lastError).toBeUndefined();
    });

    const inputs = createIssue.mock.calls.map(([, init]) => JSON.parse(init.body as string).variables.input);
    expect(inputs.map(({ title }) => title)).toEqual([
      "Calendar view flickers",
      "Calendar view loses focus",
      "Calendar view flickers",
    ]);
    for (const input of inputs) {
      expect(input).toMatchObject({
        teamId: "22163b7d-d002-4b85-99b2-6d9f96d3ee02",
        projectId: "b3c12ec1-e61e-4c88-9cfe-30fbffb2ae39",
        labelIds: ["b2b4a106-7083-4ab9-bfbc-9e9854745712"],
      });
    }
  });

  it("keeps the note saved when Linear refuses the key", async () => {
    process.env.PAPERCLIP_FEEDBACK_LINEAR_API_KEY = "lin_bad";
    vi.stubGlobal("fetch", vi.fn(async () => json({ errors: [{ message: "Authentication required" }] }, 401)));
    const result = await linearFeedbackService(fakeDb()).submit({ body: "x", pageUrl: "", attachments: [], userId: "u1" });
    expect(result).toMatchObject({ status: "saved" });
    expect((result as { message: string }).message).toContain("Linear refused the key");
  });
});
