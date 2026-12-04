import type { PaperclipRunJoinContext } from "@paperclipai/shared";

/**
 * This runtime binding is made only from the durable run row, never from the
 * task prompt, the agent's environment, or the current mutable issue recipe.
 */
export function openCodeRunJoinEnvironment(
  providerKind: string | undefined,
  run: {
    agentId: string;
    issueKey: string | null;
    runNumber: number | null;
    recipeId: string | null;
    recipeVersion: number | null;
  },
): { PAPERCLIP_RUN_JOIN_CONTEXT: string | undefined } {
  return {
    PAPERCLIP_RUN_JOIN_CONTEXT:
      providerKind === "opencode" && run.issueKey && run.runNumber !== null
        ? JSON.stringify({
            issueKey: run.issueKey,
            runNumber: run.runNumber,
            agentId: run.agentId,
            recipeId: run.recipeId,
            recipeVersion: run.recipeVersion,
          } satisfies PaperclipRunJoinContext)
        : undefined,
  };
}
