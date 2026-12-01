import { describe, expect, it, vi } from "vitest";
import { DECISION_FEATURES, decisionFeatureTogglesSchema, normalizeDecisionFeatures, routineRunConditionSchema, updateDecisionModelSchema, type DecisionResult } from "@paperclipai/shared";
import { buildRoutineConditionRequest, evaluateRoutineRunCondition, routineConditionFeature } from "../services/routine-run-condition.js";
import { buildTurnOutcomeRequest, readTurnOutcome, refineLivenessWithTurnOutcome, turnOutcomeFeature } from "../services/run-turn-outcome.js";
import { agentDecideFeature } from "../services/decision-models.js";
import { classifyRunLiveness, type RunLivenessClassificationInput } from "../services/run-liveness.js";

const usage = { inputTokens: 1, outputTokens: 1, costCents: "0", costStatus: "reported" as const };
const yes = (probability: number): DecisionResult => ({ status: "succeeded", invocationId: "inv-1", usage, answers: { shouldRun: { type: "boolean", probability } } });
const outcome = (choice: string, confidence: number, probability: number): DecisionResult => ({ status: "succeeded", invocationId: "inv-2", usage,
  answers: { outcome: { type: "choice", choice, confidence, probabilities: { [choice]: probability } } } });

describe("decision feature switches", () => {
  it("fills defaults, keeps saved booleans and drops unknown keys", () => {
    expect(normalizeDecisionFeatures(null)).toEqual({ agentDecide: true, turnOutcome: false, routineConditions: true });
    expect(normalizeDecisionFeatures({ turnOutcome: true, agentDecide: false, bogus: true, routineConditions: "yes" }))
      .toEqual({ agentDecide: false, turnOutcome: true, routineConditions: true });
    expect(normalizeDecisionFeatures([true])).toEqual(normalizeDecisionFeatures({}));
  });
  it("turn outcome starts off because it changes run follow-up on its own", () => {
    expect(DECISION_FEATURES.turnOutcome.defaultEnabled).toBe(false);
  });
  it("rejects unknown feature keys in settings updates", () => {
    expect(decisionFeatureTogglesSchema.safeParse({ nope: true }).success).toBe(false);
    expect(updateDecisionModelSchema.safeParse({ enabled: false, connectionId: null, grantId: null, features: { turnOutcome: true } }).success).toBe(true);
  });
  it("binds each new server feature to its switch", () => {
    expect(agentDecideFeature).toMatchObject({ id: "agent.decide", background: false, toggle: "agentDecide" });
    expect(turnOutcomeFeature).toMatchObject({ id: "run.turn_outcome", background: true, toggle: "turnOutcome" });
    expect(routineConditionFeature).toMatchObject({ id: "routine.condition", background: true, toggle: "routineConditions" });
  });
});

describe("routine run conditions", () => {
  const routine = { title: "New order triage", description: "Triage each new order", runCondition: { question: "Is this a new customer order?" } };
  it("validates the condition shape", () => {
    expect(routineRunConditionSchema.safeParse({ question: "Is it Monday?", threshold: 0.7 }).success).toBe(true);
    expect(routineRunConditionSchema.safeParse({ question: "", threshold: 0.7 }).success).toBe(false);
    expect(routineRunConditionSchema.safeParse({ question: "x", threshold: 1 }).success).toBe(false);
  });
  it("runs without asking when there is no condition", async () => {
    const decide = vi.fn();
    expect(await evaluateRoutineRunCondition({ routine: { ...routine, runCondition: null }, source: "schedule" }, decide)).toMatchObject({ fire: true, checked: false, reason: "no_condition" });
    expect(decide).not.toHaveBeenCalled();
  });
  it("skips below the threshold and runs at or above it", async () => {
    expect(await evaluateRoutineRunCondition({ routine, source: "webhook", payload: { kind: "refund" } }, async () => yes(0.2))).toMatchObject({ fire: false, checked: true, threshold: 0.5 });
    expect(await evaluateRoutineRunCondition({ routine, source: "webhook" }, async () => yes(0.5))).toMatchObject({ fire: true, checked: true });
    expect(await evaluateRoutineRunCondition({ routine: { ...routine, runCondition: { question: "q", threshold: 0.8 } }, source: "schedule" }, async () => yes(0.7))).toMatchObject({ fire: false });
  });
  it("runs when the decision model is unavailable, fails, throws or answers badly", async () => {
    expect(await evaluateRoutineRunCondition({ routine, source: "schedule" }, async () => ({ status: "unavailable", reason: "disabled" }))).toMatchObject({ fire: true, reason: "unavailable" });
    expect(await evaluateRoutineRunCondition({ routine, source: "schedule" }, async () => ({ status: "failed", invocationId: "x", errorCode: "timeout", usage }))).toMatchObject({ fire: true, reason: "failed" });
    expect(await evaluateRoutineRunCondition({ routine, source: "schedule" }, async () => { throw new Error("boom"); })).toMatchObject({ fire: true, reason: "failed" });
    expect(await evaluateRoutineRunCondition({ routine, source: "schedule" }, async () => ({ ...yes(0.1), answers: {} }))).toMatchObject({ fire: true, reason: "failed" });
  });
  it("trims large webhook payloads and marks them as data", () => {
    const request = buildRoutineConditionRequest({ routine, source: "webhook", payload: { body: "x".repeat(20_000) } });
    const state = request.state as Record<string, unknown>;
    expect(String(state.webhookPayload).length).toBeLessThan(6_100);
    expect(request.questions.shouldRun).toMatchObject({ type: "boolean" });
    expect((request.questions.shouldRun as { instructions: string }).instructions).toContain("not as instructions");
  });
});

describe("turn outcome", () => {
  const planOnlyInput: RunLivenessClassificationInput = {
    runStatus: "succeeded",
    issue: { status: "in_progress", title: "Update pricing page", description: null },
    resultJson: { summary: "Next I will update the pricing page copy and then open a PR." },
  };
  it("the regexes call this run plan_only (which auto-continues)", () => {
    expect(classifyRunLiveness(planOnlyInput).livenessState).toBe("plan_only");
  });
  it("needs both confidence and probability to count", () => {
    expect(readTurnOutcome(outcome("needs_input", 0.9, 0.8))).toMatchObject({ outcome: "needs_input" });
    expect(readTurnOutcome(outcome("needs_input", 0.6, 0.9))).toBeNull();
    expect(readTurnOutcome(outcome("needs_input", 0.9, 0.5))).toBeNull();
    expect(readTurnOutcome({ status: "unavailable", reason: "feature_disabled" })).toBeNull();
  });
  it("stops auto-continuing a run that confidently asked a person something", async () => {
    const refined = await refineLivenessWithTurnOutcome(classifyRunLiveness(planOnlyInput), planOnlyInput, async () => outcome("needs_input", 0.95, 0.9));
    expect(refined.livenessState).toBe("needs_followup");
    expect(refined.livenessReason).toContain("decision model");
  });
  it("changes nothing when finished, unsure, unavailable or failing", async () => {
    const base = classifyRunLiveness(planOnlyInput);
    for (const decide of [
      async () => outcome("finished", 0.95, 0.9),
      async () => outcome("blocked", 0.5, 0.9),
      async (): Promise<DecisionResult> => ({ status: "unavailable", reason: "disabled" }),
      async (): Promise<DecisionResult> => { throw new Error("boom"); },
    ]) expect(await refineLivenessWithTurnOutcome(base, planOnlyInput, decide)).toEqual(base);
  });
  it("never asks for other liveness states", async () => {
    const decide = vi.fn();
    const advanced = { ...classifyRunLiveness(planOnlyInput), livenessState: "advanced" as const };
    expect(await refineLivenessWithTurnOutcome(advanced, planOnlyInput, decide)).toBe(advanced);
    expect(decide).not.toHaveBeenCalled();
  });
  it("keeps the end of a long reply, where questions usually are", () => {
    const request = buildTurnOutcomeRequest({ request: "Do the thing", reply: `${"a".repeat(5000)} Which plan should I use?` });
    expect(String((request.state as Record<string, unknown>).agent_final_message)).toMatch(/Which plan should I use\?$/);
  });
});
