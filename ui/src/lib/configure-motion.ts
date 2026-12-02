import { MotionGlobalConfig } from "motion/react";
import { REDUCED_MOTION_QUERY } from "./motion-preferences";

// Motion's reduced-motion setting still allows non-transform tweens. Skipping
// applies the final value and completes callbacks without the visual delay.
const preference = typeof window !== "undefined" ? window.matchMedia?.(REDUCED_MOTION_QUERY) : undefined;
if (preference) {
  const sync = () => { MotionGlobalConfig.skipAnimations = preference.matches; };
  sync();
  preference.addEventListener("change", sync);
  import.meta.hot?.dispose(() => preference.removeEventListener("change", sync));
}
