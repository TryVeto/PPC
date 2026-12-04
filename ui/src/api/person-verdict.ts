import type { PersonVerdictInput, PersonVerdictReceipt } from "@paperclipai/shared";
import { api } from "./client";

/**
 * Records the operator's categorical verdict on a run's persisted Langfuse
 * trace. The build lane calls this only after the canonical Inbox or Reviews
 * action succeeded on that exact run, and keeps the same payload across retries
 * so the score stays deterministic.
 */
export const personVerdictApi = {
  record: (runId: string, input: PersonVerdictInput) =>
    api.post<PersonVerdictReceipt>(
      `/heartbeat-runs/${encodeURIComponent(runId)}/person-verdict`,
      input,
    ),
};
