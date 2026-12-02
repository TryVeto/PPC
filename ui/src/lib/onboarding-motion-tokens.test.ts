// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { motionEase, motionMilliseconds, motionNumber, motionSeconds } from "./onboarding-motion-tokens";
import { accessibleScrollBehavior } from "./motion-preferences";
import { beatDelay } from "../components/onboarding/onboarding-motion";

afterEach(() => {
  document.documentElement.removeAttribute("style");
  vi.unstubAllGlobals();
});
it("uses the CSS defaults before styles load and honors runtime token overrides", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(motionSeconds("--onboarding-motion-step")).toBe(0.28);
  expect(motionNumber("--onboarding-motion-step-travel")).toBe(8);
  document.documentElement.style.setProperty("--onboarding-motion-step", "0.7s");
  document.documentElement.style.setProperty("--onboarding-motion-step-travel", "10");
  document.documentElement.style.setProperty("--motion-ease-out-expo", "cubic-bezier(0.1, 0.2, 0.3, 1)");
  expect(motionSeconds("--onboarding-motion-step")).toBe(0.3);
  expect(motionMilliseconds("--onboarding-motion-step")).toBe(700);
  expect(motionNumber("--onboarding-motion-step-travel")).toBe(10);
  expect(motionEase("--motion-ease-out-expo")).toEqual([0.1, 0.2, 0.3, 1]);
});
it("skips choreography waits and smooth scrolling under reduced motion without removing the status hold", () => {
  let reduced = false;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  expect(beatDelay(280)).toBe(280);
  expect(accessibleScrollBehavior()).toBe("smooth");
  reduced = true;
  expect(beatDelay(280)).toBe(0);
  expect(accessibleScrollBehavior()).toBe("instant");
  expect(accessibleScrollBehavior("auto")).toBe("auto");
  expect(motionMilliseconds("--onboarding-motion-connected-hold")).toBe(2000);
});
