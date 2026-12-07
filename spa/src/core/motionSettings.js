export const MOTION_DURATION_MS = 180;
export const MOTION_BEAT_MS = 40;
export const MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";

export function prefersReducedMotion() {
  const match = globalThis.matchMedia;
  if (typeof match !== "function") return false;
  const query = match("(prefers-reduced-motion: reduce)");
  return !!(query && query.matches);
}
