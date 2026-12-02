import type { Db } from "@paperclipai/db";
import { PAPERCLIP_FEEDBACK_SKILL_KEYS, PAPERCLIP_OPERATIONAL_SKILL_KEY } from "@paperclipai/adapter-utils/server-utils";
import { decisionRequestSchema, type DecisionRequest, type DecisionResult } from "@paperclipai/shared";
import { describe, expect, it, vi } from "vitest";
import { MAX_SELECTED_SKILLS, selectTurnSkills } from "./skill-selector.js";

vi.mock("./decision-models.js", () => ({
  defineDecisionFeature: (id: string, options: { background: boolean }) => ({ id, ...options }),
}));

const db = {} as Db;
const usage = { inputTokens: null, outputTokens: null, costCents: null, costStatus: "unpriced" } as const;
const candidates = Array.from({ length: 147 }, (_, index) => ({
  key: `company/skill-${index}`,
  runtimeName: `skill-${index}--hash`,
  description: "A test skill",
}));
const input = { companyId: "company", issueId: "issue", title: "Task", description: "Task description", wakeText: "Wake message", candidates };
type Decide = NonNullable<Parameters<typeof selectTurnSkills>[2]>;
function success(request: DecisionRequest): DecisionResult {
  const state = request.state as { skills: { id: string; key: string }[] };
  return {
    status: "succeeded", invocationId: "decision", usage,
    answers: Object.fromEntries(state.skills.map(({ id, key }) => [
      id, { type: "boolean", probability: Number(key.split("-").at(-1)) / candidates.length },
    ])),
  };
}

describe("selectTurnSkills", () => {
  it("ranks across batches, sending at most 20 questions within the request size limit", async () => {
    let active = 0;
    let peak = 0;
    const decide = vi.fn<Decide>(async (context, request) => {
      expect(context).toEqual({ companyId: "company", issueId: "issue", feature: { id: "skill_selector.select", background: true }, actor: { type: "system" } });
      expect(decisionRequestSchema.safeParse(request).success).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(32_000);
      expect(Object.keys(request.questions).length).toBeLessThanOrEqual(20);
      expect(request.state).toMatchObject({ taskTitle: "Task", wakeMessage: expect.stringContaining("Wake message") });
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return success(request);
    });
    const result = await selectTurnSkills(db, {
      ...input,
      description: "😃".repeat(10_000),
      wakeText: "Wake message " + "\\\"".repeat(10_000),
      candidates: candidates.map(skill => ({ ...skill, description: "💬".repeat(10_000) })),
    }, decide);
    expect(result.skills).toEqual(candidates.slice(-MAX_SELECTED_SKILLS).map(({ key }) => ({ key, reason: "picked" })));
    expect(decide).toHaveBeenCalledTimes(8);
    expect(peak).toBe(3);
  });

  it("includes named, system and required skills outside the cap", async () => {
    const always = [PAPERCLIP_OPERATIONAL_SKILL_KEY, ...PAPERCLIP_FEEDBACK_SKILL_KEYS, "plugin/environment"];
    const result = await selectTurnSkills(db, {
      ...input, wakeText: 'Use `$skill-0--hash`.', description: "Use company/skill-1 and /skill-2.",
      requiredKeys: ["plugin/environment"],
      candidates: [...candidates, ...always.map(key => ({ key, runtimeName: key }))],
    }, async (_, request) => success(request));
    expect(result.skills.filter(skill => skill.reason === "picked")).toHaveLength(MAX_SELECTED_SKILLS);
    expect(result.skills.filter(skill => skill.reason === "named").map(skill => skill.key)).toEqual(candidates.slice(0, 3).map(skill => skill.key));
    expect(result.skills.filter(skill => skill.reason === "always_on").map(skill => skill.key)).toEqual(always);
  });

  it.each([0, 19, 20])("includes all %i assignments without calling Jev", async count => {
    const decide = vi.fn<Decide>();
    const result = await selectTurnSkills(db, { ...input, candidates: candidates.slice(0, count) }, decide);
    expect(result.skills).toHaveLength(count);
    expect(decide).not.toHaveBeenCalled();
  });

  it("retains the eligible skill set on resume and honors new named skills", async () => {
    const decide = vi.fn<Decide>();
    const result = await selectTurnSkills(db, { ...input, sessionKeys: new Set(["company/skill-100", "removed"]), wakeText: "Use $skill-0." }, decide);
    expect(result.skills).toEqual([
      { key: "company/skill-0", reason: "named" },
      { key: "company/skill-100", reason: "session_pinned" },
    ]);
    expect(decide).not.toHaveBeenCalled();
  });

  it.each([
    ["not_configured", { status: "unavailable", reason: "not_configured" }],
    ["disabled", { status: "unavailable", reason: "disabled" }],
    ["budget_blocked", { status: "unavailable", reason: "budget_blocked" }],
    ["failed:provider_error", { status: "failed", errorCode: "provider_error", invocationId: "decision", usage }],
    ["invalid_answer", { status: "succeeded", invocationId: "decision", answers: {}, usage }],
  ] as const)("falls back to the full set for %s", async (reason, response) => {
    const decide = vi.fn<Decide>(async (_, request) => {
      const state = request.state as { skills: { key: string }[] };
      return state.skills[0]?.key === candidates[20]?.key ? response : success(request);
    });
    const result = await selectTurnSkills(db, input, decide);
    expect(result.fallbackReason).toBe(reason);
    expect(result.skills.map(skill => skill.key)).toEqual(candidates.map(skill => skill.key));
  });

  it("falls back to the full set on a thrown error", async () => {
    const result = await selectTurnSkills(db, input, () => { throw new Error("network"); });
    expect(result.fallbackReason).toBe("exception");
    expect(result.skills).toHaveLength(candidates.length);
  });

  it("falls back at a shared deadline even if requests ignore abort", async () => {
    vi.useFakeTimers();
    try {
      let notifyStarted!: () => void;
      const started = new Promise<void>(resolve => { notifyStarted = resolve; });
      const decide = vi.fn<Decide>(async () => {
        notifyStarted();
        return new Promise(() => {});
      });
      const pending = selectTurnSkills(db, input, decide);
      await started;
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;
      expect(result.fallbackReason).toBe("timeout");
      expect(result.skills).toHaveLength(candidates.length);
      expect(decide.mock.calls).toHaveLength(3);
      expect(decide.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
