import { describe, expect, it } from "vitest";
import { openCodeRunJoinEnvironment } from "./open-code-run-join.js";

const pinnedRun = {
  issueKey: "JOIN-4",
  runNumber: 2,
  agentId: "63e54245-fd38-4475-9057-5a04b6ffc347",
  recipeId: "design-handoff",
  recipeVersion: 1,
};

describe("OpenCode run join projection", () => {
  it("projects only the durable join fields", () => {
    const fullRun = { ...pinnedRun, id: "internal-run-id", companyId: "company-id" };
    expect(openCodeRunJoinEnvironment("opencode", fullRun)).toEqual({
      PAPERCLIP_RUN_JOIN_CONTEXT: JSON.stringify(pinnedRun),
    });
  });

  it("replaces any configured input with undefined for unsupported or unjoined runs", () => {
    const configured = { PAPERCLIP_RUN_JOIN_CONTEXT: "spoof" };
    for (const overlay of [
      openCodeRunJoinEnvironment("codex", pinnedRun),
      openCodeRunJoinEnvironment("opencode", { ...pinnedRun, issueKey: null }),
      openCodeRunJoinEnvironment("opencode", { ...pinnedRun, runNumber: null }),
    ]) {
      expect({ ...configured, ...overlay }).toEqual({ PAPERCLIP_RUN_JOIN_CONTEXT: undefined });
    }
  });
});
