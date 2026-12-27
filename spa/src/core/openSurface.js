// One panel or menu of the Inbox open at a time.
//
// Whatever opens claims the place, and whoever held it closes first. A surface
// is `{ element(), close() }`; the same object releases the place when it shuts.

let held = null;

const TEXT_ENTRY = 'input:not([type="checkbox"], [type="radio"], [type="button"], [type="range"]), textarea, [contenteditable]:not([contenteditable="false"])';

export const isTextEntry = (element) => Boolean(element?.matches?.(TEXT_ENTRY));

/** Whether the reader has the caret in a text field, here or anywhere. */
export const typingIn = (root) => {
  const active = (root.ownerDocument || root).activeElement;
  return isTextEntry(active) && root.contains(active);
};

export function claimSurface(surface) {
  const previous = held;
  held = surface;
  if (previous && previous !== surface) previous.close();
}

export function releaseSurface(surface) {
  if (held === surface) held = null;
}

/** An open surface somebody is typing in is not the pointer's to replace. */
export const surfaceHoldsCaret = () => {
  const element = held?.element();
  return Boolean(element && typingIn(element));
};
