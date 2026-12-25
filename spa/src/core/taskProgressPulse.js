// A task's dashes that are under way pulse together. Each CSS animation starts
// when its own dash is drawn, so every one is put on the document's clock.

const PULSE = "task-progress-pulse"; // styles/taskProgress.css

/** Keeps the dashes under `host` in step until the returned call. */
export function syncTaskProgressPulse(host) {
  const align = ({ animationName, target }) => {
    if (animationName !== PULSE) return;
    for (const animation of target.getAnimations()) {
      if (animation.animationName === PULSE) animation.startTime = 0;
    }
  };
  host.addEventListener("animationstart", align);
  return () => host.removeEventListener("animationstart", align);
}
