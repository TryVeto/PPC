import { describe, expect, it } from "vitest";
import { recipeCaseInputSchema } from "./recipe-case.js";

describe("recipe case capture input", () => {
  it("allows a deliberate capture without a note, or trims the operator note", () => {
    expect(recipeCaseInputSchema.parse({})).toEqual({});
    expect(recipeCaseInputSchema.parse({ note: "  Check the source.\n" })).toEqual({
      note: "Check the source.",
    });
    expect(recipeCaseInputSchema.safeParse({ note: "a".repeat(4_000) }).success).toBe(true);
  });

  it.each([
    { note: " " },
    { note: null },
    { note: "bad\u0000note" },
    { note: "a".repeat(4_001) },
    { recipeId: "other-recipe" },
    { input: { title: "caller-selected snapshot" } },
    { outputRef: "https://example.invalid" },
  ])("rejects invalid notes and caller-supplied provenance %#", (input) => {
    expect(recipeCaseInputSchema.safeParse(input).success).toBe(false);
  });
});
