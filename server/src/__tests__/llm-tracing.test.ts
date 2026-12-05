import { describe, expect, it, vi } from "vitest";
import {
  LLM_TELEMETRY_OFF,
  initLlmTracing,
  llmTracingActive,
  llmTracingConfigured,
  providerOutcomeTrace,
  redactSpanText,
  traceLlmCall,
} from "../llm-tracing.js";

const receipt = {
  costStatus: "estimated", costCents: "0.0100000", inputTokens: 10, outputTokens: 2, providerRequestId: "req_1",
};

describe("llm tracing", () => {
  it("is configured only when both Langfuse keys are set", () => {
    expect(llmTracingConfigured({})).toBe(false);
    expect(llmTracingConfigured({ LANGFUSE_PUBLIC_KEY: "pk-lf-1" })).toBe(false);
    expect(llmTracingConfigured({ LANGFUSE_PUBLIC_KEY: " ", LANGFUSE_SECRET_KEY: "sk-lf-1" })).toBe(false);
    expect(llmTracingConfigured({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-1" })).toBe(true);
  });

  it("leaves model calls untraced, with AI SDK telemetry off, when Langfuse is not configured", async () => {
    await initLlmTracing({});
    expect(llmTracingActive()).toBe(false);
    const run = vi.fn(async (scope: Parameters<Parameters<typeof traceLlmCall>[1]>[0]) => {
      scope.end({ output: "ignored" });
      const generated = await scope.generation("call", async () => "text", () => ({ model: "m" }));
      return { telemetry: scope.telemetry, generated };
    });
    const result = await traceLlmCall({ name: "fast-response.acknowledgement", companyId: "company-1" }, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ telemetry: LLM_TELEMETRY_OFF, generated: "text" });
  });

  it("propagates errors from the model call unchanged", async () => {
    const failure = new Error("provider down");
    await expect(traceLlmCall({ name: "decision.test", companyId: "company-1" }, async () => {
      throw failure;
    })).rejects.toBe(failure);
  });

  it("records an outcome's text, closed error code and receipt", () => {
    expect(providerOutcomeTrace({ text: "On it.", receipt })).toEqual({
      output: "On it.",
      metadata: { ...receipt },
    });
    expect(providerOutcomeTrace({ errorCode: "invalid_output", receipt })).toMatchObject({
      output: null, level: "WARNING", statusMessage: "invalid_output",
    });
    expect(providerOutcomeTrace({ errorCode: "provider_failed", noProviderWork: true, receipt }, { verdict: "x" })).toMatchObject({
      output: { verdict: "x" }, level: "ERROR", statusMessage: "provider_failed", metadata: { noProviderWork: true },
    });
  });

  it("redacts secrets in every text attribute of a span and its events", () => {
    const secret = "sk-ant-api03-Abc123def456ghi789jkl012mno345pqr678stu901vwx";
    const span = {
      attributes: {
        "gen_ai.input.messages": `[{"role":"user","content":"my key is ${secret}"}]`,
        "gen_ai.request.model": "claude-haiku-4-5",
        "ai.prompt.tags": ["plain", `Bearer ${secret}`],
        "gen_ai.usage.input_tokens": 10,
      },
      events: [{ attributes: { "gen_ai.output": `OPENAI_API_KEY=${secret}` } }],
    };
    redactSpanText(span);
    const exported = JSON.stringify(span);
    expect(exported).not.toContain(secret);
    expect(span.attributes["gen_ai.request.model"]).toBe("claude-haiku-4-5");
    expect(span.attributes["gen_ai.usage.input_tokens"]).toBe(10);
    expect(span.attributes["ai.prompt.tags"][0]).toBe("plain");
  });
});
