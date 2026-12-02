import { describe, expect, it } from "vitest";
import { canvasCardLink, canvasText, isCanvasHttpsUrl, type CanvasElement } from "./canvas.js";

function element(id: string, type: string, extra: Record<string, unknown> = {}): CanvasElement {
  return { id, type, x: 0, y: 0, width: 80, height: 40, ...extra };
}

describe("canvas text", () => {
  const elements = [
    element("frame", "frame", { name: "Handoff" }),
    element("note", "text", { text: "Review the copy", frameId: "frame", customData: { canvasRole: "note" } }),
    element("label", "text", { text: "Dana", customData: { canvasRole: "label" } }),
    element("card", "embeddable", { link: canvasCardLink, customData: { canvasCard: { kind: "issue", id: "PPC-15" } } }),
    element("arrow", "arrow", { startBinding: { elementId: "note" }, endBinding: { elementId: "card" } }),
    element("deleted", "text", { text: "Private draft", isDeleted: true }),
  ];

  it("describes frames, notes, card references and connected arrows", () => {
    expect(canvasText(elements)).toBe([
      "[frame] Frame: Handoff",
      "[note] Note: Review the copy (frame frame)",
      "[card] Card: issue PPC-15",
      "[arrow] Arrow: Note: Review the copy [note] -> Card: issue PPC-15 [card]",
    ].join("\n"));
  });

  it("includes a selected frame's children in context", () => {
    expect(canvasText(elements, new Set(["frame"]))).toBe("[frame] Frame: Handoff\n[note] Note: Review the copy (frame frame)");
  });

  it("only allows HTTPS websites for embeds", () => {
    expect(isCanvasHttpsUrl("https://example.com/prototype")).toBe(true);
    for (const url of ["http://example.com", "javascript:alert(1)", "//example.com", "https://agent:secret@example.com"]) {
      expect(isCanvasHttpsUrl(url)).toBe(false);
    }
  });
});
