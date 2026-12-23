let stopWaiting = null;

/** The control with this id. A page and a dialog over it can both list the same
 *  project, so `surface` says which of them is meant. */
export function elementById(id, surface) {
  if (!id) return null;
  return surface ? [...surface.querySelectorAll("[id]")].find((each) => each.id === id) : document.getElementById(id);
}

function focusHeading(surface) {
  const heading = [...surface.querySelectorAll("h1, h2")].find((each) => each.checkVisibility?.() !== false);
  if (!heading) return;
  if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

function focusTarget(target) {
  const folded = target?.closest("details");
  if (folded) folded.open = true;
  target?.focus({ preventScroll: true });
  return Boolean(target) && document.activeElement === target;
}

/** Give focus back to the control `find` names. A page that reads its rows
 *  after it mounts has no such control yet, so its heading holds focus until
 *  the control appears or the reader moves on. */
export function returnFocus(find, surface = document.querySelector("#root")) {
  stopWaiting?.();
  if (focusTarget(find())) return;
  focusHeading(surface);
  const held = document.activeElement;
  const observer = new MutationObserver(() => {
    const moved = document.activeElement !== held && document.activeElement !== document.body;
    if (moved || focusTarget(find())) stopWaiting?.();
  });
  stopWaiting = () => {
    observer.disconnect();
    stopWaiting = null;
  };
  observer.observe(surface, { childList: true, subtree: true });
}
