import type { PersonVerdictInput, PersonVerdictReceipt } from "@paperclipai/shared";
import { api } from "./client";

/**
 * Records the operator's categorical verdict on a run. The server persists it
 * together with its delivery state and answers 202 before any Langfuse call, so
 * a retry of the same payload keeps the same verdict id and score id.
 */
export const personVerdictApi = {
  record: (runId: string, input: PersonVerdictInput) =>
    api.post<PersonVerdictReceipt>(
      `/heartbeat-runs/${encodeURIComponent(runId)}/person-verdict`,
      input,
    ),
};
