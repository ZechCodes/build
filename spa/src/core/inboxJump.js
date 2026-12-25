// The button that scrolls the Inbox grouped by project to the closest entry
// out of view with a bubble of its own (#541). The choice is
// core/inboxJumpTarget.js.
//
// Entries are measured after a paint or a change of size. A scroll only
// compares the places already measured with where the list now stands.

import { ICON_ARROW_DOWN, ICON_ARROW_UP } from "./inboxIcons.js";
import { closestOutOfView, landingTop } from "./inboxJumpTarget.js";
import { motionMs } from "./motionTokens.js";

const LANDING_ROOM = 60; // px: clear of the button at its touch size
const ARROWS = Object.freeze({ above: ICON_ARROW_UP, below: ICON_ARROW_DOWN });
const NOUNS = Object.freeze({ ask: "question", update: "update", unread: "unread" });
const ROW_BUBBLES = ".conversation-rows > .conversation-row .conversation-count";
const HEADING_BUBBLE = ".conversation-heading-bubble > .conversation-count";
const CONTROLS = ".conversation-heading, [data-conversation-key]";

function kindOf(bubble) {
  if (bubble.classList.contains("alert-ask")) return "ask";
  return bubble.classList.contains("alert-update") ? "update" : "unread";
}

/** The bubbles that count in one project: none while it is collapsed. */
function bubblesIn(section, { headingCounts = false } = {}) {
  const heading = section.querySelector(HEADING_BUBBLE);
  return [...(headingCounts && heading ? [heading] : []), ...section.querySelectorAll(ROW_BUBBLES)];
}

function bubblesOf({ ids, sections, model }) {
  if (!model.metadata) return [];
  return ids.filter((id) => model.expanded.has(id)).flatMap((id) => bubblesIn(sections[id], model.metadata.get(id)));
}

const easeOut = (progress) => 1 - (1 - progress) ** 3;
const controlOf = (bubble) => bubble.closest(CONTROLS);
const keyOf = (control) => control.dataset.conversationKey ?? control.closest("[data-inbox-group]").dataset.inboxGroup;

export function createInboxJump(list, frame) {
  const { scroll } = frame;
  const view = list.ownerDocument.defaultView;
  const button = list.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "inbox-jump";
  button.hidden = true;
  button.innerHTML = '<span class="inbox-jump-arrow" aria-hidden="true"></span><span class="inbox-jump-bubble" aria-hidden="true"></span>';
  const [arrow, mark] = button.children;
  let entries = [];
  let height = 0;
  let end = 0; // the furthest the list scrolls
  let target = null; // what the button leads to
  let travel = null; // a jump on its way: its entry, its path and its animation frame
  let pending = null; // an animation frame
  let stale = true; // whether the places need measuring

  function measure() {
    stale = false;
    height = scroll.clientHeight;
    end = scroll.scrollHeight - height;
    const origin = scroll.getBoundingClientRect().top - scroll.scrollTop;
    entries = bubblesOf(frame).map((bubble) => {
      const control = controlOf(bubble);
      const box = control.getBoundingClientRect();
      const { top, bottom } = bubble.getBoundingClientRect();
      return { key: keyOf(control), control, bubble, top: box.top - origin, bottom: box.bottom - origin, mark: (top + bottom) / 2 - origin };
    });
  }

  const window = () => ({ top: scroll.scrollTop, bottom: scroll.scrollTop + height });

  function inView(control) {
    const { top, bottom } = control.getBoundingClientRect();
    const edge = scroll.getBoundingClientRect().top;
    return top >= edge && bottom <= edge + height;
  }

  /** The entry it last led to, where that is on screen, else the first control that is. */
  function handFocusOn() {
    const last = target?.entry.control;
    const controls = [...(last?.isConnected ? [last] : []), ...scroll.querySelectorAll(CONTROLS)];
    controls.find((control) => !control.closest("[hidden], [aria-hidden=true]") && inView(control))?.focus({ preventScroll: true });
  }

  function hide() {
    if (button.hidden) return;
    if (list.ownerDocument.activeElement === button) handFocusOn();
    button.hidden = true;
  }

  function show({ entry, edge }) {
    const label = `Jump to next ${NOUNS[kindOf(entry.bubble)]} ${edge}`;
    if (button.dataset.edge !== edge) {
      button.dataset.edge = edge;
      arrow.innerHTML = ARROWS[edge];
    }
    if (button.title !== label) {
      button.title = label;
      button.setAttribute("aria-label", label);
    }
    if (mark.innerHTML !== entry.bubble.outerHTML) mark.replaceChildren(entry.bubble.cloneNode(true));
    button.hidden = false;
  }

  function update() {
    const next = closestOutOfView(entries, window());
    if (next) show(next);
    else hide();
    target = next;
  }

  /** The jump is over: arrived, or taken over by the reader. */
  function land() {
    if (!travel) return;
    view.cancelAnimationFrame(travel.frame);
    travel = null;
    update();
  }

  const goalOf = (entry, edge) => Math.min(end, landingTop({ entry, edge }, window(), LANDING_ROOM));

  // The browser's own smooth scroll ends at the first paint that holds the
  // reader's place, and does not start again, so each step is written here.
  function step(now) {
    travel.start ??= now;
    const progress = travel.duration ? Math.min(1, (now - travel.start) / travel.duration) : 1;
    scroll.scrollTop = travel.from + (travel.goal - travel.from) * easeOut(progress);
    if (progress < 1) travel.frame = view.requestAnimationFrame(step);
    else land();
  }

  /** A paint may have moved the entry, or dropped it: go to where it is now. */
  function redirect() {
    const entry = entries.find(({ key }) => key === travel.key);
    if (!entry) return land();
    const goal = goalOf(entry, travel.edge);
    travel.from += goal - travel.goal;
    travel.goal = goal;
  }

  function refresh() {
    pending = null;
    if (!scroll.isConnected || !scroll.clientHeight) return;
    if (stale) {
      measure();
      if (travel) redirect();
    }
    if (!travel) update();
  }

  function schedule() {
    pending ??= view.requestAnimationFrame(refresh);
  }

  function sync() {
    stale = true;
    schedule();
  }

  button.addEventListener("click", () => {
    measure();
    const next = closestOutOfView(entries, window());
    if (!next) return update();
    target = next;
    if (travel) view.cancelAnimationFrame(travel.frame);
    travel = { key: next.entry.key, edge: next.edge, from: scroll.scrollTop, goal: goalOf(next.entry, next.edge),
      duration: motionMs("panel", list.ownerDocument), start: null, frame: null };
    if (travel.duration) travel.frame = view.requestAnimationFrame(step);
    else step(0);
  });
  scroll.addEventListener("scroll", schedule, { passive: true });
  for (const type of ["wheel", "touchstart"]) scroll.addEventListener(type, land, { passive: true });
  const observer = view.ResizeObserver && new view.ResizeObserver(sync);
  observer?.observe(scroll);
  observer?.observe(frame.open);
  // Ahead of the list, so that a keyboard reaches it before every row.
  list.prepend(button);

  return {
    sync,
    dispose() {
      observer?.disconnect();
      if (travel) view.cancelAnimationFrame(travel.frame);
      travel = null;
      if (pending !== null) view.cancelAnimationFrame(pending);
      button.remove();
    },
  };
}
