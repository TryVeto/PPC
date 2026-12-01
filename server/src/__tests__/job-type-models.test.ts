import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { AiConnectionBinding, DecisionResult } from "@paperclipai/shared";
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
const binding: AiConnectionBinding = {
  provider: "anthropic", mode: "shared", method: "subscription",
  connectionId: job.connectionId, grantId: job.grantId,
};
const input = {
  companyId: "company", agentId: "agent", issueId: "issue", taskKey: "task", adapterType: "paperclip_runner",
  task: { title: "Build a settings card" }, responsibleUserId: null,
  humanModelOverride: false, hasSession: false, recovering: false, persisted: null,
};
const answer = (choice: string): DecisionResult => ({
  status: "succeeded", invocationId: "invocation", answers: { jobType: { type: "choice", choice } },
  usage: { inputTokens: 1, outputTokens: 1, costCents: "0.1", costStatus: "reported" },
});

function fixture(result = answer("job_1"), previous?: JobTypeDecisionRecord) {
  const decide = vi.fn(async () => result);
  const history = vi.fn(async () => previous);
  const settings = vi.fn(async () => ({ enabled: true, jobTypes: [job] }));
  const resolveBinding = vi.fn(async () => binding);
  const service = companyJobTypeModelService({} as Db, { decide, history, settings, binding: resolveBinding });
  return { service, decide, settings, resolveBinding };
}

describe("company job type selection", () => {
  it("switches the Runner profile and uses the selected connection", async () => {
    const f = fixture();
    expect(await f.service.route(input)).toMatchObject({
      record: { job, invocationId: "invocation" }, binding,
      config: { provider: "acpx", acpxAgent: "claude", model: job.model, modelReasoningEffort: "low" },
    });
    expect(f.decide).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: input.issueId, actor: { type: "system" } }),
      expect.objectContaining({ questions: { jobType: expect.objectContaining({ type: "choice" }) } }),
      expect.any(AbortSignal),
    );
  });

  it.each([
    [answer("none"), "no job type fit"],
    [{ status: "unavailable", reason: "background_disabled" } as const, "the decision model was unavailable"],
  ])("falls back when the decision yields %j", async (result, reason) => {
    expect(await fixture(result).service.route(input)).toEqual({
      record: expect.objectContaining({ job: null, reason }),
    });
  });

  it("pins both a match and a fallback without asking again", async () => {
    for (const pinned of [job, null]) {
      const f = fixture(answer("none"), { version: 1, taskKey: input.taskKey, job: pinned, reason: "previous choice" });
      expect(await f.service.route({ ...input, hasSession: true })).toMatchObject({ record: { job: pinned } });
      expect(f.decide).not.toHaveBeenCalled();
    }
  });

  it("preserves a human override and a session started before Auto", async () => {
    const f = fixture();
    expect(await f.service.route({ ...input, humanModelOverride: true })).toMatchObject({ record: { job: null, reason: "a model is set on the task" } });
    expect(await f.service.route({ ...input, hasSession: true })).toMatchObject({ record: { job: null, reason: "the task already has a session" } });
    expect(f.decide).not.toHaveBeenCalled();
  });

  it("falls back for an incompatible fixed harness or unavailable connection", async () => {
    const f = fixture();
    expect(await f.service.route({ ...input, adapterType: "codex_local" })).toMatchObject({ record: { job: null, reason: expect.stringContaining("cannot run") } });
    expect(f.resolveBinding).not.toHaveBeenCalled();
    f.resolveBinding.mockRejectedValueOnce(new Error("connection revoked"));
    expect(await f.service.route(input)).toMatchObject({ record: { job: null, reason: expect.stringContaining("connection was unavailable") } });
  });

  it("does nothing while disabled and falls back when there are no job types or the decider throws", async () => {
    const f = fixture();
    f.settings.mockResolvedValueOnce({ enabled: false, jobTypes: [job] }).mockResolvedValueOnce({ enabled: true, jobTypes: [] });
    expect(await f.service.route(input)).toBeNull();
    expect(await f.service.route(input)).toMatchObject({ record: { job: null, reason: "no job types are configured" } });
    expect(f.decide).not.toHaveBeenCalled();
    f.decide.mockRejectedValueOnce(new Error("timeout"));
    expect(await f.service.route(input)).toMatchObject({ record: { job: null, reason: "the decision model failed" } });
  });
});
