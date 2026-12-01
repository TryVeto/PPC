import { describe, expect, it } from "vitest";
import { decisionRequestSchema } from "./decision-models.js";
import { jobTypeDecisionRequest, jobTypeRuntimeConfig, MAX_JOB_TYPES, parseJobTypeAnswer, updateJobTypeModelsSchema } from "./job-type-models.js";

const job = {
  name: "Designing frontends", useWhen: "Building or restyling UI pages",
  connectionId: "6b94801a-a2fa-4a1b-82b6-4044db1cf9c6", grantId: "dc250bd3-5560-4b06-9c90-057fbaafdd30",
  model: "claude-sonnet-5-5", effort: "low",
};

describe("job type routing contracts", () => {
  it("sends one ordered choice question with a fallback and bounded task context", () => {
    const request = jobTypeDecisionRequest({ title: "Build a settings card", description: "x".repeat(4050) }, Array(MAX_JOB_TYPES).fill(job));
    expect(request.state).toMatchObject({ title: "Build a settings card", description: "x".repeat(4000) });
    expect(Object.keys(request.questions)).toEqual(["jobType"]);
    expect(request.questions.jobType).toMatchObject({
      criteria: { job_1: "Designing frontends: Building or restyling UI pages", none: "None of these job types fits this task" },
    });
    expect(decisionRequestSchema.safeParse(request).success).toBe(true);
  });

  it("distinguishes a known job, no match and an invalid answer", () => {
    expect(parseJobTypeAnswer({ type: "choice", choice: "job_1" }, [job])).toBe(job);
    expect(parseJobTypeAnswer({ type: "choice", choice: "none" }, [job])).toBeNull();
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

  it("keeps a long task and valid criteria inside the decision request byte budget", () => {
    const jobs = Array(10).fill({ ...job, useWhen: "界".repeat(650) });
    expect(updateJobTypeModelsSchema.safeParse({ enabled: true, jobTypes: jobs }).success).toBe(true);
    const request = jobTypeDecisionRequest({ title: "界".repeat(500), description: "界".repeat(4000) }, jobs);
    expect(new TextEncoder().encode(JSON.stringify(request)).length).toBeLessThanOrEqual(32_000);
  });
});
