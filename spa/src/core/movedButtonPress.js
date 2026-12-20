// A panel that slides can carry a button out from under a held press. The
// release then lands on whatever is there instead, and the browser clicks that,
// so the press is lost although the pointer never left the button itself.

/** How far a hand may drift during a press that still means the same button. */
const STILL_PX = 8;

const heldStill = (press, event) => Math.hypot(event.clientX - press.x, event.clientY - press.y) <= STILL_PX;

const standsUnder = (button, { x, y }) => {
  const box = button.getBoundingClientRect();
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
};

const movedAway = (press, event) =>
  press.button.isConnected && heldStill(press, event) && !standsUnder(press.button, press);

/** Give a click back to the button in `host` it was pressed on, when that
 *  button moved and the pointer did not. Returns the way to stop. */
export function keepPressOnMovedButton(host) {
  const document = host.ownerDocument;
  let press = null;
  const onDown = (event) => {
    const button = event.button === 0 && host.contains(event.target) ? event.target.closest("button") : null;
    press = button && { button, x: event.clientX, y: event.clientY };
  };
  const onCancel = () => { press = null; };
  const onClick = (event) => {
    if (event.detail === 0) return; // The keyboard's or a script's, not this press ending.
    const held = press;
    press = null;
    if (!held || held.button.contains(event.target) || !movedAway(held, event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    held.button.click();
  };
  const listeners = { pointerdown: onDown, pointercancel: onCancel, click: onClick };
  for (const [type, listener] of Object.entries(listeners)) document.addEventListener(type, listener, true);
  return () => {
    for (const [type, listener] of Object.entries(listeners)) document.removeEventListener(type, listener, true);
  };
}
