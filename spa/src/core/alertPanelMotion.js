// Resize the real panel so that the conversation follows its edge. Keep the
// contents at their expanded size under the rounded clip: words never rewrap.
import { motionTiming } from "./motionTokens.js";

function shape(host) {
  const { width, height } = host.getBoundingClientRect();
  const { borderRadius, borderColor, backgroundColor, marginBottom, boxShadow } = getComputedStyle(host);
  return { width: `${width}px`, height: `${height}px`, borderRadius, borderColor, backgroundColor, marginBottom, boxShadow };
}

function measure(host, parts, folding, paint) {
  const before = shape(host);
  const content = parts.content.getBoundingClientRect();
  // Measuring the pill must not let the transcript grow and clamp scrollTop.
  if (folding) {
    host.style.height = before.height;
    host.classList.add("is-folded");
  }
  paint();
  const after = shape(host);
  if (folding) {
    after.height = `${parts.content.getBoundingClientRect().height + 2 * host.clientTop}px`;
    host.classList.remove("is-folded");
    host.style.removeProperty("height");
  }
  return { before, after, size: folding ? content : parts.content.getBoundingClientRect() };
}

export function animateFold(host, parts, folding, paint, finish) {
  const timing = motionTiming("panel");
  if (!timing.duration || !host.animate) return null;
  const { before, after, size } = measure(host, parts, folding, paint);
  // Both faces share the live button. While shrinking, let the expanded
  // controls fade out at their original positions, out of the tab order.
  host.classList.add("is-changing");
  const animations = [];
  function play(element, frames) {
    animations.push(element.animate(frames, { ...timing, fill: "both" }));
  }
  // Let the words fade before the clip moves over them. The symbol and
  // filled count travel on opposite edges of the same surface throughout.
  const resize = folding
    ? [before, { ...before, offset: 0.22 }, after]
    : [before, { ...after, offset: 0.93 }, after];
  play(host, resize);
  const fixed = { width: `${size.width}px`, height: `${size.height}px` };
  play(parts.content, [fixed, fixed]);
  const card = folding
    ? [{ opacity: 1 }, { opacity: 0, offset: 0.22 }, { opacity: 0 }]
    : [{ opacity: 0 }, { opacity: 0, offset: 0.9 }, { opacity: 1 }];
  const pill = folding
    ? [{ opacity: 0 }, { opacity: 1, offset: 0.52 }, { opacity: 1 }]
    : [{ opacity: 1 }, { opacity: 1, offset: 0.55 }, { opacity: 0, offset: 0.94 }, { opacity: 0 }];
  const controls = [parts.source, parts.go, parts.steps, parts.back, parts.card];
  for (const part of controls) part.inert = true;
  const label = parts.fold.querySelectorAll(":scope > :not(.alert-panel-pill)");
  for (const part of [...controls, ...label]) play(part, card);
  play(parts.pill, pill);
  function cancel() {
    animations[0].onfinish = null;
    host.classList.remove("is-changing");
    for (const part of controls) part.inert = false;
    for (const animation of animations) animation.cancel();
  }
  animations[0].onfinish = () => {
    cancel();
    finish();
  };
  return { cancel, reverse: () => animations.forEach((animation) => animation.reverse()) };
}
