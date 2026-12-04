import { z } from "zod";

/** The two categorical outcomes an operator can record on a run's trace. */
export const PERSON_VERDICT_VALUES = ["accepted", "sent_back"] as const;
export type PersonVerdictValue = (typeof PERSON_VERDICT_VALUES)[number];

/** Bound notes before sending feedback to Langfuse. */
export const PERSON_VERDICT_NOTE_MAX_LENGTH = 4_000;

/**
 * Body of POST /api/heartbeat-runs/:runId/person-verdict.
 *
 * `decidedAt` is when the person decided, not when the request was sent, so a
 * retry of the same decision keeps the same timestamp and the same score id.
 * A sent-back verdict has to say what to change; an acceptance may.
 */
export const personVerdictInputSchema = z.object({
  value: z.enum(PERSON_VERDICT_VALUES),
  note: z.string().trim().min(1).max(PERSON_VERDICT_NOTE_MAX_LENGTH).optional(),
  decidedAt: z.string().datetime(),
}).strict().superRefine((value, ctx) => {
  if (value.value === "sent_back" && value.note == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["note"],
      message: "A sent-back verdict needs a note",
    });
  }
});

export type PersonVerdictInput = z.infer<typeof personVerdictInputSchema>;

/** Receipt for a verdict accepted for ingestion on the identified trace. */
export type PersonVerdictReceipt = {
  scoreId: string;
  traceId: string;
  issueKey: string;
  runNumber: number;
};
