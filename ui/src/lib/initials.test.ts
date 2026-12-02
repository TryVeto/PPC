import { expect, it } from "vitest";
import { deriveInitials } from "./initials";

it.each([
  ["  Ada Lovelace  ", "AL"],
  ["👩🏽‍💻 Developer", "👩🏽‍💻D"],
  ["🇨🇦🧑‍🚀🧪", "🇨🇦🧑‍🚀"],
  ["e\u0301va Noël", "E\u0301N"],
  ["   ", ""],
])("returns whole avatar initials for %j", (name, initials) => {
  expect(deriveInitials(name)).toBe(initials);
});
