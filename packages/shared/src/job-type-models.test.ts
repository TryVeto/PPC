import { describe, expect, it } from "vitest";
import { decisionRequestSchema } from "./decision-models.js";
import { defaultJobTypeEffort, DEFAULT_JOB_TYPE_CONFIDENCE_BAR, jobTypeDecisionRequest, jobTypeRuntimeConfig, MAX_JOB_TYPES, parseJobTypeAnswer, updateJobTypeModelsSchema } from "./job-type-models.js";

const job = {
  name: "Designing frontends", useWhen: "Building or restyling UI pages",
  connectionId: "6b94801a-a2fa-4a1b-82b6-4044db1cf9c6", grantId: "dc250bd3-5560-4b06-9c90-057fbaafdd30",
  model: "claude-sonnet-5-5", effort: "low",
};

describe("job type routing contracts", () => {
  it("sends one ordered choice question with a fallback and bounded task context", () => {
    const request = jobTypeDecisionRequest({ title: "Build a settings card", description: "x".repeat(4050) }, Array(MAX_JOB_TYPES - 1).fill(job));
    expect(request.state).toMatchObject({ title: "Build a settings card", description: "x".repeat(4000) });
    expect(Object.keys(request.questions)).toEqual(["jobType"]);
    expect(request.questions.jobType).toMatchObject({
      criteria: { job_1: "Designing frontends: Building or restyling UI pages", none: "None of these job types fits this task", hold: "No safe progress is possible on this task right now" },
    });
    expect(decisionRequestSchema.safeParse(request).success).toBe(true);
  });

  it("distinguishes a known job, no match and an invalid answer", () => {
    expect(parseJobTypeAnswer({ type: "choice", choice: "job_1" }, [job])).toBe(job);
    expect(parseJobTypeAnswer({ type: "choice", choice: "none" }, [job])).toBeNull();
    expect(parseJobTypeAnswer({ type: "choice", choice: "hold" }, [job])).toBe("hold");
    expect(parseJobTypeAnswer({ type: "choice", choice: "job_2" }, [job])).toBeUndefined();
    expect(parseJobTypeAnswer({ type: "boolean", probability: 1 }, [job])).toBeUndefined();
  });

  it("uses the correct harness and effort fields and clears inherited effort", () => {
    expect(jobTypeRuntimeConfig("paperclip_runner", job)).toMatchObject({ provider: "acpx", acpxAgent: "claude", modelReasoningEffort: "low" });
    expect(jobTypeRuntimeConfig("claude_local", job)).toMatchObject({ effort: "low" });
    expect(jobTypeRuntimeConfig("codex_local", job)).toBeNull();
    expect(jobTypeRuntimeConfig("paperclip_runner", { model: "gpt-6.2-sol" })).toEqual({
      provider: "codex", acpxAgent: undefined, model: "gpt-6.2-sol", modelReasoningEffort: undefined, reasoningEffort: undefined, effort: undefined,
    });
  });

  it("enforces the current model catalog, effort support and choice limit", () => {
    const valid = (jobTypes: unknown[]) => updateJobTypeModelsSchema.safeParse({ enabled: true, jobTypes }).success;
    expect(valid([job])).toBe(true);
    expect(valid([{ ...job, model: "claude-haiku-5-5" }])).toBe(false);
    expect(valid([{ ...job, effort: "ultra" }])).toBe(false);
    expect(valid([{ ...job, model: "gpt-6.1-sol" }])).toBe(false);
    expect(valid(Array(MAX_JOB_TYPES + 1).fill(job))).toBe(false);
    expect(valid(Array(MAX_JOB_TYPES).fill({ ...job, useWhen: "界".repeat(600) }))).toBe(false);
  });

  it("allows all 19 existing job types and puts hold in a separate choice at the provider limit", () => {
    const request = jobTypeDecisionRequest({ title: "Task" }, Array(MAX_JOB_TYPES).fill(job));
    expect(request.questions.safety).toMatchObject({ type: "choice", criteria: { hold: expect.any(String) } });
    expect(request.questions.jobType).toMatchObject({ criteria: { job_19: expect.any(String) } });
    expect(decisionRequestSchema.safeParse(request).success).toBe(true);
  });

  it("validates fallback targets and the confidence bar and exposes safe default efforts", () => {
    const { connectionId, grantId, model } = job;
    const fallback = { connectionId, grantId, model, effort: "low" };
    const valid = { enabled: true, jobTypes: [job], confidenceBar: DEFAULT_JOB_TYPE_CONFIDENCE_BAR, fallback, holdFallback: null };
    expect(updateJobTypeModelsSchema.safeParse(valid).success).toBe(true);
    for (const patch of [{ confidenceBar: 1.01 }, { confidenceBar: -0.1 }, { confidenceBar: "0.8" },
      { fallback: { ...fallback, effort: "ultra" } }, { holdFallback: { ...fallback, grantId: "invalid" } }]) {
      expect(updateJobTypeModelsSchema.safeParse({ ...valid, ...patch }).success).toBe(false);
    }
    expect(defaultJobTypeEffort("gpt-6.2-sol", false)).toBe("low");
    expect(defaultJobTypeEffort("gpt-6.2-sol", true)).toBe("low");
    expect(defaultJobTypeEffort("claude-sonnet-5-5", true)).toBe("low");
    expect(defaultJobTypeEffort("claude-haiku-5-5", true)).toBeUndefined();
  });

  it("keeps a long task and valid criteria inside the decision request byte budget", () => {
    const jobs = Array(10).fill({ ...job, useWhen: "界".repeat(650) });
    expect(updateJobTypeModelsSchema.safeParse({ enabled: true, jobTypes: jobs }).success).toBe(true);
    const request = jobTypeDecisionRequest({ title: "界".repeat(500), description: "界".repeat(4000) }, jobs);
    expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThanOrEqual(32_000);
  });
});
