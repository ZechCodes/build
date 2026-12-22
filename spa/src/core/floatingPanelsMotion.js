// How a floating panel's height moves when what it holds changes, and how much
// room the conversation leaves it. Opening and closing are the stylesheet's.
import { motionTiming } from "./motionTokens.js";

const HEIGHT_ANIMATION = "floating-panel-height";

const animate = (element, keyframes, timing) =>
  (timing.duration && element.animate ? element.animate(keyframes, timing) : null);

/** Change what `panel` holds and let its height travel there from wherever it
 *  stands, mid-travel included. */
export function resizeWith(panel, change) {
  const from = panel.getBoundingClientRect().height;
  panel.getAnimations?.().filter(({ id }) => id === HEIGHT_ANIMATION).forEach((running) => running.cancel());
  change();
  const to = panel.getBoundingClientRect().height;
  if (Math.abs(to - from) < 1) return;
  const running = animate(panel, { height: [`${from}px`, `${to}px`] }, motionTiming("panel"));
  if (running) running.id = HEIGHT_ANIMATION;
}

export const fadeIn = (element) => animate(element, { opacity: [0, 1] }, motionTiming("fast"));

/** Keep `--floating-panels-room` on `host` as the height from it to the end of
 *  the conversation, which the stylesheet gives the panel a share of. */
export function trackRoom(host) {
  const conversation = host.parentElement;
  const measure = () => {
    if (host.hidden) return;
    const room = conversation.getBoundingClientRect().bottom - host.getBoundingClientRect().top;
    host.style.setProperty("--floating-panels-room", `${Math.max(0, Math.round(room))}px`);
  };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
  observer?.observe(conversation);
  return { measure, dispose: () => observer?.disconnect() };
}
