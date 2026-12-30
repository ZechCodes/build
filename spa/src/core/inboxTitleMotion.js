import { motionMs } from "./motionTokens.js";

// The words and icons share one reversible timeline. Stagger the letters with
// keyframe offsets, not delays, so even the last letter can turn back now.
function frames(start, incoming) {
  const sign = incoming ? -1 : 1;
  const rest = { transform: "none", opacity: 1, filter: "blur(0)" };
  const edge = { transform: `translate(${sign * 6}px, ${-sign * 10}px) rotateX(65deg) rotate(${sign * 10}deg)`,
    opacity: 0, filter: "blur(1.2px)" };
  const spring = { ...rest, transform: `translate(${-sign * 0.9}px, ${sign}px)` };
  return incoming ? [
    edge, { ...edge, offset: start + 0.28 },
    { ...spring, offset: start + 0.58, easing: "ease-out" }, { ...rest, offset: start + 0.72 }, rest,
  ] : [
    rest, { ...rest, offset: start, easing: "ease-in" },
    { ...spring, offset: start + 0.14 }, { ...edge, offset: start + 0.44 }, edge,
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

function rollLetters(title, groupings, timing, animations) {
  if (title.checkVisibility?.() === false) return null;
  const page = title.ownerDocument;
  const layer = page.createElement("span");
  layer.className = "inbox-title-roll";
  layer.setAttribute("aria-hidden", "true");
  layer.append(wordLayer(page, groupings.inbox.title), wordLayer(page, groupings.projects.title));
  title.append(layer);

  for (const row of layer.children) {
    const cells = [...row.children];
    cells.forEach((cell, i) => {
      const start = 0.28 * i / (cells.length - 1);
      animations.push(cell.animate(frames(start, row === layer.lastChild), timing));
    });
  }
  return layer;
}

function roll(title, iconButton, groupings, timing, done) {
  const page = title.ownerDocument;
  const animations = [];
  const layer = rollLetters(title, groupings, timing, animations);
  // Keep the icon pair in step with the middle letters, even in a narrow
  // header where only the icon and chevron fit.
  iconButton.innerHTML = groupings.inbox.icon + groupings.projects.icon;
  animations.push(iconButton.firstElementChild.animate(frames(0.14, false), timing),
    iconButton.lastElementChild.animate(frames(0.14, true), timing));

  const preference = page.defaultView.matchMedia?.("(prefers-reduced-motion: reduce)");
  function settle() {
    preference?.removeEventListener?.("change", settle);
    layer?.remove();
    for (const animation of animations) {
      animation.onfinish = animation.oncancel = null;
      animation.cancel();
    }
    done();
  }

  preference?.addEventListener?.("change", settle);
  const first = animations[0];
  first.oncancel = settle;
  first.onfinish = () => {
    // A press can reverse the roll while the finish event is queued.
    if (first.playState === "finished") settle();
  };
  function reverse() {
    // At time zero reverse() would jump to the other end of the timeline.
    const target = first.playbackRate > 0 ? 0 : timing.duration;
    if (first.currentTime === target) return settle();
    for (const animation of animations) animation.reverse();
  }
  return { settle, reverse };
}

function rollDuration(iconButton) {
  if (!iconButton.animate || iconButton.checkVisibility?.() === false) return 0;
  return 2 * motionMs("panel", iconButton.ownerDocument);
}

export function createInboxTitleMotion(title, groupings, iconButton) {
  const label = title.querySelector(".inbox-title-word");
  let running = null;
  let current = null;
  function finish() {
    running = null;
    iconButton.innerHTML = groupings[current].icon;
  }

  return (face, switching) => {
    if (current === face) return;
    const duration = switching && current ? rollDuration(iconButton) : 0;
    current = face;
    label.textContent = groupings[face].title;
    if (!duration) {
      if (running) running.settle();
      else finish();
    } else if (running) {
      running.reverse();
    } else {
      const direction = face === "projects" ? "normal" : "reverse";
      running = roll(title, iconButton, groupings, { duration, direction, fill: "both" }, finish);
    }
  };
}
