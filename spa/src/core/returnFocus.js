const HEADING = "#root h1, #root h2";
let stopWaiting = null;

function focusHeading() {
  const heading = [...document.querySelectorAll(HEADING)].find((each) => each.checkVisibility?.() !== false);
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
export function returnFocus(find) {
  stopWaiting?.();
  if (focusTarget(find())) return;
  focusHeading();
  const held = document.activeElement;
  const observer = new MutationObserver(() => {
    const moved = document.activeElement !== held && document.activeElement !== document.body;
    if (moved || focusTarget(find())) stopWaiting?.();
  });
  stopWaiting = () => {
    observer.disconnect();
    stopWaiting = null;
  };
  observer.observe(document.querySelector("#root"), { childList: true, subtree: true });
}
