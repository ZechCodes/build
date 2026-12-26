// Which side of the window the reader is on: the page, or the chat beside it.
//
// The side last clicked, typed in or tabbed into, or the one the reader last
// asked for: a chat opened from a list is the side they turned to, and so is a
// page they moved to. Hovering and scrolling say nothing, which is why presses
// are read from `click`: a finger that scrolls a pane never clicks it. The
// inbox list, the menus and the dialogs are not a side, so using one leaves
// the answer as it was.
//
// A greyed side keeps its nav (core/shadeCover.js). A press there turns to the
// side; focus passing through it does not, or a reader on the keys could never
// reach the shade that stands after it.

export const PAGE_SIDE = "page";
export const CHAT_SIDE = "chat";

/** A control in a nav that acts for the whole window, such as the running voice
 *  session's Mute and Stop: using it is not turning to the side it stands in. */
export const OVER_SHADE = "[data-over-shade]";
/** The shade over a side (core/mismatchShade.js) acts for itself. */
const NOT_A_SIDE = `[data-mismatch-shade], ${OVER_SHADE}`;
/** What stands above each side's shade, whichever conversation is open. */
export const NAV = { [PAGE_SIDE]: "#view-head", [CHAT_SIDE]: ".rail-head, .task-chat-header" };
/** What stays usable while its side is greyed: the nav, and voice in the page's bottom bar. */
export const SPARED = { ...NAV, [PAGE_SIDE]: `${NAV[PAGE_SIDE]}, #voice-desktop` };
/** On a side's host while it is greyed. */
export const GREYED = "data-greyed";
export const GREYED_NAV = Object.values(SPARED).map((spared) => `[${GREYED}] :is(${spared})`).join(", ");
const SIDES = [["#view", PAGE_SIDE], ["#conversation-host", CHAT_SIDE]];
const TOUCHES = ["click", "focusin", "keydown", "input"];
const PASSING = ["focusin", "keydown"];

let side = PAGE_SIDE;
const listeners = new Set();

export const focusedSide = () => side;

export function setFocusedSide(next) {
  if (next === side) return;
  side = next;
  for (const listener of [...listeners]) listener();
}

/** `listener()` whenever the reader turns to the other side. */
export function subscribeFocusedSide(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function follow(target) {
  if (!target?.closest || target.closest(NOT_A_SIDE)) return;
  const found = SIDES.find(([selector]) => target.closest(selector));
  if (found) setFocusedSide(found[1]);
}

function onTouch({ type, target }) {
  if (PASSING.includes(type) && target?.closest?.(GREYED_NAV)) return;
  follow(target);
}

/** A press inside a frame reaches this document only as the focus it takes. */
function onWindowBlur() {
  if (document.activeElement?.tagName === "IFRAME") follow(document.activeElement);
}

/** Watch the page's own events. Returns the way out. */
export function watchFocusedSide() {
  for (const type of TOUCHES) document.addEventListener(type, onTouch, true);
  window.addEventListener("blur", onWindowBlur);
  return () => {
    for (const type of TOUCHES) document.removeEventListener(type, onTouch, true);
    window.removeEventListener("blur", onWindowBlur);
    side = PAGE_SIDE;
  };
}
