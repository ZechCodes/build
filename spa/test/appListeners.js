// Each test imports a fresh app over the same window and document. Without
// this, the routers of earlier tests still hear its hash changes and draw their
// own pages into its #root.
import { vi } from "vitest";

/** Collects what is listened to from here on; the answer takes it all down. */
export function trackAppListeners(targets = [window, document]) {
  const stops = targets.map((target) => {
    const added = [];
    const listen = target.addEventListener;
    const spy = vi.spyOn(target, "addEventListener").mockImplementation((...args) => {
      added.push(args);
      return listen.apply(target, args);
    });
    return () => {
      spy.mockRestore();
      for (const args of added) target.removeEventListener(...args);
    };
  });
  return () => stops.forEach((stop) => stop());
}
