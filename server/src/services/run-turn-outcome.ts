import type { DecisionRequest, DecisionResult } from "@paperclipai/shared";
import { defineDecisionFeature } from "./decision-models.js";
import { runOutcomeText, type RunLivenessClassification, type RunLivenessClassificationInput } from "./run-liveness.js";

/**
 * Turn outcome: when the liveness regexes call a finished run `plan_only` (which
 * auto-continues it), ask the decision model how the run actually ended. If it
 * confidently ended by asking for input or reporting it could not proceed, the
 * run becomes `needs_followup`, so Paperclip stops auto-continuing a run whose
 * agent is waiting on a person. Zero authority: this never upgrades a state,
 * never touches issue status, and any unsure or missing answer changes nothing.
 * Adapted from Craft Agents' turn outcome (Apache-2.0).
 */
export const turnOutcomeFeature = defineDecisionFeature("run.turn_outcome", { background: true, toggle: "turnOutcome" });

export type TurnOutcome = "finished" | "needs_input" | "blocked";
export const TURN_OUTCOME_MIN_CONFIDENCE = 0.7;
export const TURN_OUTCOME_MIN_PROBABILITY = 0.6;
/** Questions and blockers usually come last, so the end of the output is kept. */
export const TURN_OUTCOME_MAX_REPLY_CHARS = 3_000;
export const TURN_OUTCOME_MAX_REQUEST_CHARS = 800;
const OUTCOMES: readonly TurnOutcome[] = ["finished", "needs_input", "blocked"];

export function buildTurnOutcomeRequest(input: { request?: string | null; reply: string }): DecisionRequest {
  const reply = input.reply.trim();
  const request = input.request?.trim();
  return {
    state: {
      ...(request ? { task: request.slice(0, TURN_OUTCOME_MAX_REQUEST_CHARS) } : {}),
      agent_final_message: reply.length > TURN_OUTCOME_MAX_REPLY_CHARS ? `…${reply.slice(-TURN_OUTCOME_MAX_REPLY_CHARS)}` : reply,
    },
    questions: {
      outcome: {
        type: "choice",
        instructions: "How did the agent end this run? A closing offer of more help does not mean the agent needs input.",
        criteria: {
          finished: "The agent did what was asked, answered the question, or is simply continuing its own work. A closing offer of optional further help still counts as finished.",
          needs_input: "The work is not done: the agent cannot continue without an answer, decision, confirmation, credentials or other information from a person.",
          blocked: "The agent could not complete the task: an error it cannot fix, missing access or permissions, or it declined.",
        },
      },
    },
  };
}

/** The confident outcome in a decision result, or null. */
export function readTurnOutcome(result: DecisionResult | null): { outcome: TurnOutcome; confidence: number } | null {
  if (!result || result.status !== "succeeded") return null;
  const answer = result.answers.outcome;
  if (!answer || answer.type !== "choice") return null;
  const outcome = OUTCOMES.find((candidate) => candidate === answer.choice);
  if (!outcome || answer.confidence === undefined || answer.confidence < TURN_OUTCOME_MIN_CONFIDENCE) return null;
  if ((answer.probabilities?.[outcome] ?? 0) < TURN_OUTCOME_MIN_PROBABILITY) return null;
  return { outcome, confidence: answer.confidence };
}

/** Returns the classification unchanged unless the model confidently says the run waits on a person or gave up. Never throws. */
export async function refineLivenessWithTurnOutcome(
  classification: RunLivenessClassification,
  input: RunLivenessClassificationInput,
  decide: (request: DecisionRequest) => Promise<DecisionResult>,
): Promise<RunLivenessClassification> {
  if (classification.livenessState !== "plan_only" || input.runStatus !== "succeeded") return classification;
  const reply = runOutcomeText(input);
  if (!reply.trim()) return classification;
  const request = input.issue ? [input.issue.title, input.issue.description].filter(Boolean).join("\n\n") : null;
  let result: DecisionResult | null;
  try { result = await decide(buildTurnOutcomeRequest({ request, reply })); }
  catch { return classification; }
  const read = readTurnOutcome(result);
  if (!read || read.outcome === "finished") return classification;
  return {
    ...classification,
    livenessState: "needs_followup",
    livenessReason: read.outcome === "needs_input"
      ? "Run ended by asking a person for input, so it is not auto-continued (decision model)"
      : "Run reported it could not proceed, so it is not auto-continued (decision model)",
    lastUsefulActionAt: null,
  };
}
