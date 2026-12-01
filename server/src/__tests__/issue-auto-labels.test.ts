import { describe, expect, it } from "vitest";
import { autoLabelCandidates, autoLabelQuestion, issueAutoLabelFeature } from "../services/issue-auto-labels.js";

const row = (id: string, name: string, extra: Partial<{ description: string | null; parentId: string | null; autoApply: boolean }> = {}) => ({
  id,
  name,
  description: extra.description ?? null,
  parentId: extra.parentId ?? null,
  autoApply: extra.autoApply ?? true,
});

describe("issue auto-labels", () => {
  it("is a background decision feature so Jev can run without a person present", () => {
    expect(issueAutoLabelFeature).toMatchObject({ id: "issue_labels.auto_assign", background: true });
  });

  it("offers Jev only leaf labels that are switched on", () => {
    const candidates = autoLabelCandidates([
      row("area", "Area", { description: "Which part of the product" }),
      row("billing", "Billing", { parentId: "area", description: "Charges and invoices" }),
      row("ui", "UI", { parentId: "area", autoApply: false }),
      row("bug", "Bug"),
      row("manual", "Manual only", { autoApply: false }),
    ]);
    expect(candidates.map(candidate => candidate.id)).toEqual(["billing", "bug"]);
    expect(candidates[0]).toMatchObject({ groupName: "Area", groupDescription: "Which part of the product" });
  });

  it("skips every label in a group that is switched off", () => {
    const candidates = autoLabelCandidates([
      row("area", "Area", { autoApply: false }),
      row("billing", "Billing", { parentId: "area" }),
      row("bug", "Bug"),
    ]);
    expect(candidates.map(candidate => candidate.id)).toEqual(["bug"]);
  });

  it("asks about the label by its group path and description", () => {
    const question = autoLabelQuestion({
      id: "billing", name: "Billing", description: "Charges and invoices", groupName: "Area", groupDescription: null,
    });
    expect(question).toContain('"Area / Billing"');
    expect(question).toContain("Charges and invoices");
  });
});
