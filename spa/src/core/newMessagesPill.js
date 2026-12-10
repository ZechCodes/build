// Floating timeline navigation. The dock has zero height so it stays out
// of the geometry used to place timeline entries.
import { scrollWithin } from "./scrollWithin.js";

export function mountNewMessagesPill(scroller, {
  targetSelector, edgeSelector, scrollEnd = () => scroller.scrollHeight - scroller.clientHeight, toolbar,
}) {
  let jumping = false;
  let dock = null;
  let unreadButton = null;
  let edgeButton = null;
  let observedContent = null;
  const target = () => scroller.querySelector(targetSelector);
  let jumpToTop = false;
  const update = () => {
    if (!dock) return;
    const line = target();
    updateUnread(line);
    updateEdge();
    dock.hidden = (!unreadButton || unreadButton.hidden) && (!edgeButton || edgeButton.hidden);
    if (!line && dock.hidden) dock.remove();
    else {
      const parent = toolbar ? toolbar() : scroller;
      if (parent && dock.parentElement !== parent) parent.append(dock);
    }
  };

  const updateUnread = (line) => {
    const below = line && line.getBoundingClientRect().top >= scroller.getBoundingClientRect().bottom;
    if (unreadButton) unreadButton.hidden = jumping || !below;
    if (!below) jumping = false;
  };

  const updateEdge = () => {
    if (!edgeButton) return;
    const timeline = scroller.querySelector(edgeSelector);
    const end = scrollEnd();
    edgeButton.hidden = !timeline?.getClientRects().length || end <= 1;
    jumpToTop = end - scroller.scrollTop <= 1;
    const label = jumpToTop ? "Jump to top" : "Jump to bottom";
    if (edgeButton.textContent !== label) edgeButton.textContent = label;
  };

  const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
  const observeLayout = () => {
    const content = [...scroller.children].find((child) => child !== dock);
    if (observedContent === content) return;
    resizeObserver?.disconnect();
    observedContent = content;
    resizeObserver?.observe(scroller);
    if (content) resizeObserver?.observe(content);
  };
  const jump = () => {
    const line = target();
    if (!line) return;
    jumping = true;
    update();
    scrollWithin(scroller, line);
  };

  const jumpEdge = () => {
    scroller.scrollTop = jumpToTop ? 0 : scrollEnd();
    update();
  };

  const makeButton = (className, onClick) => {
    const button = scroller.ownerDocument.createElement("button");
    button.className = className;
    button.type = "button";
    button.addEventListener("click", onClick);
    dock.append(button);
    return button;
  };

  const mountDock = () => {
    dock = scroller.ownerDocument.createElement("div");
    dock.className = "new-messages-dock";
    if (edgeSelector) edgeButton = makeButton("timeline-edge-pill", jumpEdge);
  };

  const mountUnreadButton = () => {
    unreadButton = makeButton("new-messages-pill", jump);
    unreadButton.textContent = "New messages";
    unreadButton.setAttribute("aria-label", "Jump to first unread activity");
    if (edgeButton) dock.insertBefore(unreadButton, edgeButton);
  };

  const sync = () => {
    const line = target();
    if (!dock && !line && !edgeSelector) return;
    if (!dock) mountDock();
    if (line && !unreadButton) mountUnreadButton();
    if (!line && unreadButton) {
      unreadButton.remove();
      unreadButton = null;
    }
    observeLayout();
    update();
  };
  scroller.addEventListener("scroll", update, { passive: true });
  window.addEventListener("resize", update);
  return {
    sync,
    update,
    dispose() {
      scroller.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      resizeObserver?.disconnect();
      dock?.remove();
    },
  };
}
