import type { RecipeCaseInput, RecipeCaseReceipt } from "@paperclipai/shared";
import { api } from "./client";

export const recipeCasesApi = {
  add: (runId: string, input: RecipeCaseInput = {}) =>
    api.post<RecipeCaseReceipt>(`/heartbeat-runs/${encodeURIComponent(runId)}/cases`, input),
};
