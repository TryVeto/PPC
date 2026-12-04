import { z } from "zod";
import { PERSON_VERDICT_NOTE_MAX_LENGTH } from "./person-verdict.js";

export const recipeCaseInputSchema = z.object({
  note: z.string().trim().min(1).max(PERSON_VERDICT_NOTE_MAX_LENGTH)
    .refine((note) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(note), {
      message: "Case notes must not contain control characters.",
    }).optional(),
}).strict();

export type RecipeCaseInput = z.infer<typeof recipeCaseInputSchema>;

export type RecipeCaseReceipt = {
  id: string;
  runId: string;
  recipeId: string;
  recipeVersion: number;
  label: string;
  note?: string;
  deliveryStatus: "pending" | "delivered";
};
