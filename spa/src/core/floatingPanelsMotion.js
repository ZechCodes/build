// How a floating panel's height moves when what it holds changes, and how much
// room the conversation leaves it. Opening and closing are the stylesheet's.
import { restoreConversationLanding } from "./openingPosition.js";
import { whenReaderSettles, writeScrollTop } from "./paintKeepingPlace.js";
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

/** Only the closed bar needs space before the first message. The rest of
 *  the layer overlays the transcript. Sticky offsets and jumps follow its
 *  actual height, including every frame of a reversal or category change. */
export function trackPanelEdge(host, scroller, onEdge) {
  const layer = host.querySelector(".floating-panels-layer");
  const bar = host.querySelector("[data-floating-panels-bar]");
  const sync = () => {
    const { top, width } = scroller.getBoundingClientRect();
    if (width) onEdge(Math.max(top, layer.getBoundingClientRect().bottom));
  };
  let height = 0;
  let cancelSpacer;
  const applySpacer = () => {
    // Measure in layout pixels even when the panel is scaling in.
    const next = bar.offsetHeight;
    const delta = next - height;
    const top = scroller.scrollTop;
    if (delta) scroller.style.setProperty("--activity-bar-height", `${next}px`);
    height = next;
    // The rail opts out of native scroll anchoring. Outside a held
    // landing keep the same text in view across a change to the spacer.
    if (!restoreConversationLanding(scroller) && delta && top > 0 && scroller.matches(".rail-body")) {
      writeScrollTop(scroller, top + delta);
    }
    sync();
  };
  const observer = new ResizeObserver(entries => {
    const activity = entries.find(entry => entry.target === layer);
    if (activity) scroller.style.setProperty("--activity-height", `${activity.contentRect.height}px`);
    if (activity || bar.offsetHeight !== height) {
      cancelSpacer?.();
      cancelSpacer = whenReaderSettles(scroller, applySpacer);
    }
    sync();
  });
  observer.observe(layer);
  observer.observe(scroller);
  const content = scroller.querySelector("[data-task-chat-content]");
  if (content) observer.observe(content);
  scroller.addEventListener("scroll", sync);
  return {
    sync,
    dispose() {
      cancelSpacer?.();
      observer.disconnect();
      scroller.removeEventListener("scroll", sync);
      scroller.style.removeProperty("--activity-height");
      scroller.style.removeProperty("--activity-bar-height");
    },
  };
}
