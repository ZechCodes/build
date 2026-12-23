// Where the Inbox's groups stand (#1666).
//
// One scroller holds two stacks. Expanded groups read downwards from the top
// of the content; collapsed groups rest against the foot, and stay in reach
// there when the content above overflows. A group changes stack when it is
// expanded or collapsed, and both stacks keep the one canonical order.
//
// A change of stack is shown as travel from where the group stood to where it
// now belongs; a paint that moves no group starts no motion, and leaves the
// reader's place in the scroller where it was.

import { inboxMotion } from "./inboxMotion.js";
const STOPS = ".conversation-heading, .conversation-row";
const IN_FLOW = "inbox-anchored-in-flow";
const ROOM_FOR_ROWS = 120; // px: a heading and one row, at their touch sizes

function put(stack, section, before) {
  if (section.parentNode === stack && section.nextElementSibling === before) return;
  if (section.isConnected && typeof stack.moveBefore === "function") {
    try {
      stack.moveBefore(section, before);
      return;
    } catch { /* A browser that cannot move it in one step re-inserts it. */ }
  }
  stack.insertBefore(section, before);
}

function fill(stack, sections) {
  let before = null;
  for (const section of [...sections].reverse()) {
    put(stack, section, before);
    before = section;
  }
}

const stackOf = (frame, expanded, id) => (expanded.has(id) ? frame.open : frame.anchored);

/** The groups standing in the wrong stack for `expanded`. */
export function misplacedGroups(frame, expanded) {
  return frame.ids.filter((id) => frame.sections[id].parentNode !== stackOf(frame, expanded, id));
}

export function placeGroups(frame, expanded, inline = false) {
  if (inline) return fill(frame.open, frame.ids.map(id => frame.sections[id]));
  const standing = (stack) => frame.ids.filter((id) => stackOf(frame, expanded, id) === stack).map((id) => frame.sections[id]);
  fill(frame.open, standing(frame.open));
  fill(frame.anchored, standing(frame.anchored));
}

/**
 * Focus and scrolling stop short of the groups resting on the foot. Where
 * those would leave no room for a row, they scroll with the content instead.
 */
export function clearTheFoot(frame) {
  const height = frame.anchored.offsetHeight;
  const rests = frame.scroll.clientHeight - height >= ROOM_FOR_ROWS;
  frame.anchored.classList.toggle(IN_FLOW, !rests);
  frame.coveredByFoot = rests ? height : 0;
  frame.scroll.style.scrollPaddingBottom = `${frame.coveredByFoot}px`;
}

/** Keep that true as the panel or the resting groups change size between paints. */
export function watchTheFoot(frame) {
  if (typeof ResizeObserver !== "function") return;
  const observer = new ResizeObserver(() => clearTheFoot(frame));
  observer.observe(frame.scroll);
  observer.observe(frame.anchored);
}

/** Bring a group that has just opened into the reader's view, heading first. */
function reveal(frame, section) {
  const view = frame.scroll.getBoundingClientRect();
  const box = section.getBoundingClientRect();
  const below = box.bottom - (view.bottom - frame.coveredByFoot);
  const room = box.top - view.top;
  if (below > 0 && room > 0) frame.scroll.scrollTop += Math.min(below, room);
}

/**
 * Call before the groups change stack. What it returns, called once they have,
 * sends every group from where it stood to where it stands.
 */
export function groupTravel(frame, moved, expanded) {
  const sections = frame.ids.map((id) => frame.sections[id]);
  const play = inboxMotion.capture(sections);
  return () => {
    clearTheFoot(frame);
    const opened = moved.filter((id) => expanded.has(id)).map((id) => frame.sections[id]);
    if (opened[0]) reveal(frame, opened[0]);
    play(new Set(moved.map((id) => frame.sections[id])));
    for (const section of opened) inboxMotion.appear(section.querySelector(".conversation-fold"));
  };
}

/**
 * Hold the reader's place across a paint that moves no group: the first
 * heading or row in view stays where it is, whatever arrived above it.
 */
export function holdReaderPlace(frame) {
  const { scroll } = frame;
  if (!scroll.scrollTop) return () => {};
  const top = scroll.getBoundingClientRect().top;
  const held = [...frame.open.querySelectorAll(STOPS)].find((stop) => stop.getBoundingClientRect().bottom > top);
  if (!held) return () => {};
  const stoodAt = held.getBoundingClientRect().top;
  return () => {
    if (held.isConnected) scroll.scrollTop += held.getBoundingClientRect().top - stoodAt;
  };
}
