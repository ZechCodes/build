import { motionMs } from "./motionTokens.js";

// The two words share one reversible timeline. Stagger the letters with
// keyframe offsets, not delays, so even the last letter can turn back now.
function frames(start, incoming, direction) {
  const sign = incoming ? -direction : direction;
  const rest = { transform: "none", opacity: 1, filter: "blur(0)" };
  const edge = { transform: `translate(${sign * 6}px, ${incoming ? 10 : -10}px) rotateX(65deg) rotate(${sign * 10}deg)`,
    opacity: 0, filter: "blur(1.5px)" };
  const spring = { ...rest, transform: `translate(${-sign * 0.9}px, ${incoming ? -1 : 1}px)` };
  return incoming ? [
    edge, { ...edge, offset: start + 0.23 },
    { ...spring, offset: start + 0.53, easing: "ease-out" }, { ...rest, offset: start + 0.72 }, rest,
  ] : [
    rest, { ...rest, offset: start, easing: "ease-in" },
    { ...spring, offset: start + 0.12 }, { ...edge, offset: start + 0.38 }, edge,
  ];
}

function wordLayer(page, word) {
  const row = page.createElement("span");
  for (const letter of word) {
    const cell = page.createElement("span");
    cell.dataset.letter = letter;
    row.append(cell);
  }
  return row;
}

function roll(title, from, to, direction, duration, done) {
  const page = title.ownerDocument;
  const layer = page.createElement("span");
  layer.className = "inbox-title-roll";
  layer.setAttribute("aria-hidden", "true");
  layer.append(wordLayer(page, from), wordLayer(page, to));
  title.append(layer);

  const animations = [];
  const preference = page.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)");
  function settle() {
    preference?.removeEventListener?.("change", settle);
    layer.remove();
    for (const animation of animations) {
      animation.onfinish = animation.oncancel = null;
      animation.cancel();
    }
    done();
  }

  for (const row of layer.children) {
    const cells = [...row.children];
    if (direction < 0) cells.reverse();
    cells.forEach((cell, i) => {
      const start = 0.28 * i / (cells.length - 1);
      animations.push(cell.animate(frames(start, row === layer.lastChild, direction), { duration, fill: "both" }));
    });
  }
  preference?.addEventListener?.("change", settle);
  animations[0].onfinish = animations[0].oncancel = settle;
  return { settle, reverse: () => animations.forEach(animation => animation.reverse()) };
}

export function createInboxTitleMotion(title) {
  const label = title.firstElementChild;
  let running = null;
  return (word, direction) => {
    const previous = label.textContent;
    if (word === previous) return;
    label.textContent = word;
    const duration = direction && previous && motionMs("panel", title.ownerDocument) * 2;
    if (!duration || !title.animate || title.checkVisibility?.() === false) {
      running?.settle();
    } else if (running) {
      running.reverse();
    } else {
      running = roll(title, previous, word, direction, duration, () => { running = null; });
    }
  };
}
