import { describe, expect, it } from "vitest";
import { applyDefaultModelToNewAgent } from "./default-models.js";

describe("default thinking for new agents", () => {
  const claude = { category: "everyday", model: "claude-sonnet-5-5", effort: "medium", binding: null } as const;
  const codex = { ...claude, model: "gpt-6.2-sol", effort: "ultra" };

  it("uses the effort field the selected harness reads", () => {
    expect(applyDefaultModelToNewAgent({ adapterType: "paperclip_runner" }, claude)?.adapterConfig)
      .toEqual({ provider: "acpx", acpxAgent: "claude", model: claude.model, modelReasoningEffort: "medium" });
    expect(applyDefaultModelToNewAgent({ adapterType: "claude_local" }, claude)?.adapterConfig)
      .toEqual({ model: claude.model, effort: "medium" });
    expect(applyDefaultModelToNewAgent({ adapterType: "codex_local" }, codex)?.adapterConfig)
      .toEqual({ model: codex.model, modelReasoningEffort: "ultra" });
  });

  it("preserves an explicit effort and does not apply to a different or explicit model", () => {
    expect(applyDefaultModelToNewAgent({ adapterType: "claude_local", adapterConfig: { effort: "low" } }, claude)?.adapterConfig)
      .toEqual({ model: claude.model, effort: "low" });
    expect(applyDefaultModelToNewAgent({ adapterType: "codex_local" }, claude)).toBeNull();
    expect(applyDefaultModelToNewAgent({ adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } }, claude))
      .toBeNull();
  });
});
