// Which row or project heading of the grouped Inbox shows its action buttons
// (#639), and what their presses do. One shows them at a time: the one under
// the mouse, the one the keyboard is in, or the one held by a finger.
//
// What is shown is remembered by key, never by element, so a paint that
// replaces the row, or moves it, leaves its buttons, its open list and its
// question where the reader had them.

import { createAnchoredMenu } from "./anchoredMenu.js";
import { mountLongPress } from "./longPress.js";
import { keepPressOnMovedButton } from "./movedButtonPress.js";

const STRIP = "[data-row-actions]";
const SHOWN = "data-actions-shown";
const PARTS = `.conversation-heading, [data-conversation-key], ${STRIP}`;
const HOSTS = ".conversation-row, [data-inbox-group]";
const LISTED = '[data-row-action][aria-haspopup="menu"]';

const stripOf = (host) => host?.querySelector(`:scope > ${STRIP}`) || null;
const mainButton = (host) => host.querySelector(":scope > button");
const keyOf = (host) => (host.dataset.key ? `row:${host.dataset.key}` : `group:${host.dataset.inboxGroup}`);
const rowKeyOf = (key) => (key?.startsWith("row:") ? key.slice("row:".length) : null);
const actionButton = (host, id) => stripOf(host)?.querySelector(`[data-row-action="${id}"]`) || null;

/** The row or project section a press or a move landed in, when it has buttons. */
function hostOf(target) {
  const host = target.closest?.(PARTS)?.parentElement;
  return stripOf(host) ? host : null;
}

/**
 * `modelOf()` is the model of the moment. `repaintAround(host)` paints the
 * group a row stands in again, for its question to appear or go.
 */
export function createInboxRowReveal(scroll, { modelOf, repaintAround, onPressChange }) {
  const document = scroll.ownerDocument;
  let shown = null; // { key, by: "pointer" | "focus" | "hold" }
  let asking = null; // the id of the action the shown row asks about
  let listing = null; // { key, id }: whose list is open
  let over = null; // the key under the mouse
  let dismissed = null; // the key whose buttons the reader sent away
  let acted = false; // whether the shown row's buttons have done their work
  let painting = false;
  let at = null; // where the mouse last was
  let still = null; // where it was at the last paint or key press, until it moves
  let pressed = null;
  let releaseTimer;

  const hosts = () => [...scroll.querySelectorAll(HOSTS)].filter(stripOf);
  const hostNamed = (key) => (key ? hosts().find((host) => keyOf(host) === key) : undefined) || null;
  const hostAt = (target) => (scroll.contains(target) ? hostOf(target) : null);
  const optionOf = (key, id) => modelOf().rowActions?.optionsFor(rowKeyOf(key), Date.now()).find((option) => option.id === id);
  const pinned = () => Boolean(asking || menu.owner());

  const menu = createAnchoredMenu(document, {
    title: "Conversation actions",
    className: "inbox-row-menu",
    ownerSelector: LISTED,
    itemsFor(button) {
      listing = { key: keyOf(button.closest(HOSTS)), id: button.dataset.rowAction };
      return optionOf(listing.key, listing.id)?.options || [];
    },
    onChoose: (action) => act(listing.key, action),
  });

  /** Writes who shows its buttons on the page. */
  function mark() {
    const host = hostNamed(shown?.key);
    for (const other of scroll.querySelectorAll(`[${SHOWN}]`)) if (other !== host) other.removeAttribute(SHOWN);
    host?.setAttribute(SHOWN, shown.by);
  }

  function repaint(key) {
    const host = hostNamed(key);
    if (!host) return;
    painting = true;
    repaintAround(host);
    painting = false;
  }

  /** Turn the buttons into a question, or back when `id` is null. */
  function pose(id) {
    if (asking === id) return;
    asking = id;
    repaint(shown.key);
    mark();
  }

  function show(next) {
    if (shown?.key === next?.key) return;
    if (asking) pose(null);
    acted = false;
    shown = next;
    mark();
  }

  function sendAway() {
    dismissed = shown.key;
    show(null);
  }

  function focusedHost() {
    const focused = document.activeElement;
    const host = focused && hostAt(focused);
    return host && focused.matches(":focus-visible") && keyOf(host) !== dismissed ? { key: keyOf(host), by: "focus" } : null;
  }

  function pointAt(host) {
    const key = host && keyOf(host);
    if (key !== over && dismissed === over) dismissed = null;
    over = key;
    if (pinned()) return;
    show(key && key !== dismissed ? { key, by: "pointer" } : focusedHost());
  }

  /** Followed over the whole page: a panel may be what the mouse rests on. */
  function onMouseMove(event) {
    if (event.pointerType !== "touch") at = { x: event.clientX, y: event.clientY };
  }

  /** A row that comes under a resting mouse, because a paint moved it or a
   *  panel over it closed, was not pointed at. */
  function onPointer(event) {
    if (event.pointerType === "touch") return;
    if (still && event.clientX === still.x && event.clientY === still.y) return;
    still = null;
    at = { x: event.clientX, y: event.clientY };
    pointAt(event.type === "pointerleave" ? null : hostOf(event.target));
  }

  function onFocus({ target }) {
    if (painting || menu.owner()) return;
    const host = hostAt(target);
    if (host) return focusIn(host, target);
    dismissed = null;
    if (asking || shown?.by !== "pointer") show(null);
  }

  function focusIn(host, target) {
    const key = keyOf(host);
    const button = Boolean(target.closest(STRIP));
    const byKeyboard = target.matches(":focus-visible");
    if (byKeyboard) still = at;
    if (button || key !== dismissed) dismissed = null;
    if (button || (dismissed === null && byKeyboard)) show({ key, by: "focus" });
  }

  function release() {
    clearTimeout(releaseTimer);
    if (!pressed) return;
    pressed = null;
    onPressChange?.(false);
  }

  // Keep the list still until the click that follows pointerup. Cancellation
  // (including a touch turning into a scroll) can resume motion at once.
  function onRelease(event) {
    if (!pressed || event.pointerId !== pressed.pointerId) return;
    if (event.type === "pointercancel") release();
    else releaseTimer = setTimeout(release, 0);
  }

  function trackPress({ target, pointerId, button, isPrimary }) {
    if (button !== 0 || isPrimary === false) return;
    release();
    if (!scroll.contains(target) && !menu.contains(target)) return;
    pressed = { pointerId };
    onPressChange?.(true);
  }

  /** A press on the shown row beside its buttons takes back the question, or
   *  the buttons a finger brought up; one anywhere else sends them away. */
  function onPress(event) {
    trackPress(event);
    const { target } = event;
    if (!shown || menu.contains(target)) return;
    const host = hostAt(target);
    if (!host || keyOf(host) !== shown.key) return show(null);
    if (target.closest(STRIP)) return;
    if (shown.by === "hold") show(null);
    else pose(null);
  }

  function takeBack() {
    const id = asking;
    pose(null);
    const host = hostNamed(shown.key);
    (actionButton(host, id) || mainButton(host)).focus({ preventScroll: true });
  }

  /** One level at a time: the question, then the buttons. A mouse resting on a
   *  row leaves the key to whoever else wants it. */
  function onEscape(event) {
    if (event.key !== "Escape" || event.defaultPrevented || !shown) return;
    const host = hostNamed(shown.key);
    const within = host.contains(document.activeElement);
    if (asking || within || shown.by === "hold") {
      event.preventDefault();
      event.stopPropagation();
    }
    if (asking) return takeBack();
    if (within) toRow(host);
    sendAway();
  }

  function toRow(host) {
    dismissed = keyOf(host);
    mainButton(host).focus({ preventScroll: true });
  }

  function act(key, action) {
    acted = true;
    if (shown?.by === "hold") sendAway();
    void modelOf().rowActions?.onChoose(rowKeyOf(key), action);
  }

  function confirm() {
    const { key } = shown;
    const id = asking;
    const option = optionOf(key, id);
    if (!option || option.disabled) return takeBack();
    toRow(hostNamed(key));
    sendAway();
    act(key, id);
  }

  const ANSWERS = { confirm, cancel: takeBack };

  function press(button) {
    const id = button.dataset.rowAction;
    if (ANSWERS[id]) return ANSWERS[id]();
    const host = button.closest(HOSTS);
    const key = keyOf(host);
    const option = optionOf(key, id);
    if (!option) return;
    if (shown?.key !== key) show({ key, by: "focus" });
    if (option.options) return menu.toggle(button);
    if (!option.confirm) return act(key, id);
    pose(id);
    actionButton(hostNamed(key), "cancel")?.focus({ preventScroll: true });
  }

  const hold = mountLongPress(scroll, {
    targetOf: (event) => hostOf(event.target),
    canStart: (event) => event.pointerType !== "mouse" && !event.target.closest(STRIP),
    onReveal(host) {
      dismissed = null;
      show(null);
      show({ key: keyOf(host), by: "hold" });
    },
    onDismiss() {},
  });

  const stopKeepingPress = keepPressOnMovedButton(scroll);
  const moved = () => { still = null; };
  scroll.addEventListener("pointerover", onPointer);
  scroll.addEventListener("pointermove", onPointer);
  scroll.addEventListener("pointerleave", onPointer);
  scroll.addEventListener("wheel", moved, { passive: true });
  scroll.addEventListener("keydown", menu.onKey);
  document.addEventListener("pointermove", onMouseMove, true);
  document.addEventListener("focusin", onFocus);
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("pointerup", onRelease, true);
  document.addEventListener("pointercancel", onRelease, true);
  document.defaultView.addEventListener("blur", release);
  // After the list's own, which shuts the list and leaves the buttons.
  document.addEventListener("keydown", onEscape, true);

  return {
    press,
    repositionMenu: () => menu.settle(),
    /** The action a row asks about, for its paint. */
    askingOf: (rowKey) => (shown && rowKeyOf(shown.key) === rowKey ? asking : null),
    /** The row whose buttons the reader has open and has not used yet. */
    engagedRow: () => (acted ? null : rowKeyOf(shown?.key)),
    /** A project's button was pressed: a finger is done with them. */
    used() { if (shown?.by === "hold") sendAway(); },
    beforePaint() { painting = true; },
    /** Call once the paint has settled where everything stands. */
    settle() {
      painting = false;
      still = at;
      const host = hostNamed(shown?.key);
      if (!host) shown = null;
      if (!host || !actionButton(host, "cancel")) asking = null;
      menu.settle(() => {
        const button = actionButton(hostNamed(listing.key), listing.id);
        return button?.matches(LISTED) ? button : null;
      });
      mark();
    },
    close() {
      release();
      menu.close();
      if (shown) show(null);
      hold.clear();
    },
    dispose() {
      release();
      stopKeepingPress();
      menu.dispose();
      hold.dispose();
      document.removeEventListener("pointermove", onMouseMove, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("pointerup", onRelease, true);
      document.removeEventListener("pointercancel", onRelease, true);
      document.defaultView.removeEventListener("blur", release);
      document.removeEventListener("keydown", onEscape, true);
    },
  };
}
