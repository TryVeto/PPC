import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { MAX_JOB_TYPES, type AiConnectionBinding, type DecisionResult, type ResolvedDefaultModel, type UpdateJobTypeModels } from "@paperclipai/shared";
import { jobTypeDecisionMessage } from "../services/heartbeat/job-type-routing.js";
import { companyJobTypeModelService, type JobTypeDecisionRecord } from "../services/job-type-models.js";

// This suite exercises routing policy with injected I/O. The settings API
// suite covers the actual connection and database services.
vi.mock("@paperclipai/db", () => ({ companyJobTypeModels: {}, heartbeatRuns: {} }));
vi.mock("../services/activity-log.js", () => ({ persistActivity: vi.fn(), publishActivity: vi.fn() }));
vi.mock("../services/ai-connections.js", () => ({ aiConnectionService: vi.fn() }));
vi.mock("../services/company-default-models.js", () => ({ companyDefaultModelService: () => ({}) }));
vi.mock("../services/decision-models.js", () => ({
  decisionModelService: () => ({}),
  defineDecisionFeature: (id: string, options: { background: boolean }) => ({ id, ...options }),
}));

const job = {
  name: "Designing frontends", useWhen: "Building or restyling UI pages",
  connectionId: "6b94801a-a2fa-4a1b-82b6-4044db1cf9c6", grantId: "dc250bd3-5560-4b06-9c90-057fbaafdd30",
  model: "claude-sonnet-5-5", effort: "low",
};
const binding = {
  provider: "anthropic", mode: "shared", method: "subscription",
  connectionId: job.connectionId, grantId: job.grantId,
} satisfies AiConnectionBinding;
const input = {
  companyId: "company", agentId: "agent", issueId: "issue", taskKey: "task", adapterType: "paperclip_runner",
  task: { title: "Build a settings card" }, responsibleUserId: null,
  humanModelOverride: false, hasSession: false, recovering: false, persisted: null,
};
const answer = (choice: string, confidence = 0.95): DecisionResult => ({
  status: "succeeded", invocationId: "invocation", answers: { jobType: { type: "choice", choice, confidence } },
  usage: { inputTokens: 1, outputTokens: 1, costCents: "0.1", costStatus: "reported" },
});

const fallback = { connectionId: job.connectionId, grantId: job.grantId, model: "claude-sonnet-5-5", effort: "low" };
const holdFallback = { ...fallback, model: "claude-haiku-5-5", effort: undefined };
const defaultSettings: UpdateJobTypeModels = { enabled: true, jobTypes: [job], fallback, holdFallback };
const usage = { inputTokens: 1, outputTokens: 1, costCents: "0.1", costStatus: "reported" } as const;

function fixture(result = answer("job_1")) {
  const decide = vi.fn(async () => result);
  let previous: JobTypeDecisionRecord | undefined;
  const history = vi.fn(async (_input: unknown, key: string): Promise<JobTypeDecisionRecord | undefined> => {
    if ("cacheKey" in (previous ?? {}) && previous?.version === 2 && previous.cacheKey === key) return previous;
    return undefined;
  });
  const settings = vi.fn(async (): Promise<UpdateJobTypeModels> => defaultSettings);
  const backgroundAllowed = vi.fn(async () => true);
  const lightDefault = vi.fn(async (): Promise<ResolvedDefaultModel> => ({
    category: "light", model: "gpt-6.2-sol",
    binding: { ...binding, provider: "openai" },
  }));
  const resolveBinding = vi.fn(async () => binding);
  const service = companyJobTypeModelService({} as Db, {
    decide, history, settings, backgroundAllowed, lightDefault, binding: resolveBinding,
  });
  async function route(overrides: Partial<Parameters<typeof service.route>[0]> = {}) {
    const outcome = await service.route({ ...input, ...overrides });
    if (outcome) previous = outcome.record;
    return outcome;
  }
  return { route, decide, settings, resolveBinding, backgroundAllowed, lightDefault, history };
}

describe("company job type selection", () => {
  it("switches the Runner profile and uses the selected connection at the confidence bar", async () => {
    const f = fixture(answer("job_1", 0.8));
    expect(await f.route()).toMatchObject({
      record: { job, source: "fresh", confidence: 0.8, chosenModel: job.model, invocationId: "invocation" }, binding,
      config: { provider: "acpx", acpxAgent: "claude", model: job.model, modelReasoningEffort: "low" },
    });
    expect(f.decide).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: input.issueId, actor: { type: "system" } }),
      expect.objectContaining({ questions: { jobType: expect.objectContaining({ type: "choice" }) } }),
      expect.any(AbortSignal),
    );
  });

  it.each([
    [answer("job_1", 0.62), "low_confidence", fallback.model],
    [answer("none", 0.62), "low_confidence", fallback.model],
    [answer("hold", 0.2), "hold", holdFallback.model],
    [answer("none"), undefined, null],
    [answer("job_1"), undefined, job.model],
  ])("caches a successful answer for a retry and warm resume (%j)", async (result, reason, model) => {
    const f = fixture(result);
    const first = await f.route();
    expect(first?.record).toMatchObject({ source: reason ? "fallback" : "fresh", fallbackReason: reason, chosenModel: model });
    const second = await f.route({ hasSession: true });
    expect(second?.record).toMatchObject({ source: "cached", fallbackReason: reason, chosenModel: model });
    expect(f.decide).toHaveBeenCalledTimes(1);
    expect(jobTypeDecisionMessage(second!.record, null)).toContain("(cached)");
  });

  it("uses the hold answer from the second question at the job-type limit", async () => {
    const f = fixture({
      status: "succeeded", invocationId: "invocation", usage,
      answers: {
        jobType: { type: "choice", choice: "job_19", confidence: 0.99 },
        safety: { type: "choice", choice: "hold", confidence: 0.7 },
      },
    });
    f.settings.mockResolvedValueOnce({ ...defaultSettings, jobTypes: Array(MAX_JOB_TYPES).fill(job) });
    expect(await f.route()).toMatchObject({
      record: { source: "fallback", fallbackReason: "hold", confidence: 0.7, chosenModel: holdFallback.model },
    });
  });

  it.each([
    ["error", { status: "failed", invocationId: "invocation", errorCode: "provider_failed", usage }],
    ["timeout", { status: "failed", invocationId: "invocation", errorCode: "timeout", usage }],
    ["unavailable", { status: "unavailable", reason: "not_configured" }],
  ] as const)("uses the fallback for %s and calls the decider again on retry", async (reason, result) => {
    const f = fixture(result);
    expect(await f.route()).toMatchObject({ record: { source: "fallback", fallbackReason: reason, confidence: null }, config: { model: fallback.model } });
    f.decide.mockResolvedValueOnce(answer("job_1"));
    expect(await f.route({ hasSession: true })).toMatchObject({ record: { source: "fresh", job } });
    expect(f.decide).toHaveBeenCalledTimes(2);
  });

  it("bounds a decider that does not return and aborts its request", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.decide.mockImplementationOnce(() => new Promise(() => {}));
      const routing = f.route();
      await vi.advanceTimersByTimeAsync(8000);
      expect(await routing).toMatchObject({ record: { fallbackReason: "timeout" }, config: { model: fallback.model } });
      expect(f.decide).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ aborted: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the configured fallback for thrown errors", async () => {
    const f = fixture();
    f.decide.mockRejectedValueOnce(new Error("connection failed"));
    const outcome = await f.route();
    expect(outcome?.record).toMatchObject({ source: "fallback", fallbackReason: "error", chosenModel: fallback.model });
  });

  it("asks again after task text or policy changes", async () => {
    const f = fixture();
    const first = await f.route();
    f.history.mockResolvedValueOnce(first!.record);
    const updatedTask = { title: input.task.title, description: "Only update the docs." };
    const changed = await f.route({ task: updatedTask, hasSession: true });
    expect(changed?.record).toMatchObject({ source: "fresh" });
    expect(f.decide).toHaveBeenCalledTimes(2);
    let previous = changed;
    for (const policy of [
      { ...defaultSettings, confidenceBar: 1 },
      { ...defaultSettings, jobTypes: [{ ...job, useWhen: "New criterion" }] },
      { ...defaultSettings, fallback: { ...fallback, effort: "medium" } },
      { ...defaultSettings, holdFallback: fallback },
    ]) {
      f.settings.mockResolvedValueOnce(policy);
      f.history.mockResolvedValueOnce(previous!.record);
      previous = await f.route({ task: updatedTask, hasSession: true });
      expect(previous?.record).toMatchObject({ source: policy.confidenceBar === 1 ? "fallback" : "fresh" });
    }
    expect(f.decide).toHaveBeenCalledTimes(6);
  });

  it("uses Light jobs at low or lowest valid effort when the fallbacks are unset", async () => {
    const f = fixture(answer("job_1", 0.62));
    f.settings.mockResolvedValue({ enabled: true, jobTypes: [job] });
    const uncertain = await f.route();
    expect(uncertain).toMatchObject({ config: { model: "gpt-6.2-sol", modelReasoningEffort: "low" } });
    expect(jobTypeDecisionMessage(uncertain!.record, null)).toBe("Auto model: decision model unsure (0.62 < 0.8); using fallback GPT-6.2 Sol low");
    f.decide.mockResolvedValueOnce(answer("hold"));
    expect(await f.route({ task: { title: "Hold this task" } })).toMatchObject({
      config: { model: "gpt-6.2-sol", modelReasoningEffort: "low" },
    });
    f.lightDefault.mockResolvedValueOnce({ category: "light", model: holdFallback.model, binding: null });
    expect(await f.route()).toMatchObject({ record: { target: null, reason: expect.stringContaining("no usable connection") } });
  });

  it("preserves a human override and a session started before Auto", async () => {
    const f = fixture();
    expect(await f.route({ humanModelOverride: true })).toBeNull();
    expect(await f.route({ hasSession: true })).toBeNull();
    expect(f.decide).not.toHaveBeenCalled();
  });

  it("runs as configured for an incompatible fixed harness or unavailable connection", async () => {
    const f = fixture(answer("hold"));
    expect(await f.route({ adapterType: "codex_local" })).toMatchObject({ record: { target: null, reason: expect.stringContaining("cannot run") } });
    expect(f.resolveBinding).not.toHaveBeenCalled();
    f.resolveBinding.mockRejectedValueOnce(new Error("connection revoked"));
    expect(await f.route()).toMatchObject({ record: { target: null, reason: expect.stringContaining("connection was unavailable") } });
  });

  it("runs as configured while Auto is disabled, when there are no job types, or background decisions are disabled", async () => {
    const f = fixture();
    f.settings.mockResolvedValueOnce({ enabled: false, jobTypes: [job] }).mockResolvedValueOnce({ enabled: true, jobTypes: [] });
    expect(await f.route()).toBeNull();
    expect(await f.route()).toBeNull();
    f.backgroundAllowed.mockResolvedValueOnce(false);
    expect(await f.route()).toBeNull();
    expect(f.decide).not.toHaveBeenCalled();
    f.decide.mockResolvedValueOnce({ status: "unavailable", reason: "background_disabled" });
    expect(await f.route()).toBeNull();
  });

  it("replays a pass 1 decision when recovering an already admitted run", async () => {
    const f = fixture();
    const persisted = { version: 1, taskKey: input.taskKey, job, reason: "matched" };
    expect(await f.route({ recovering: true, persisted })).toMatchObject({ record: persisted, config: { model: job.model } });
    expect(f.decide).not.toHaveBeenCalled();
  });
});
