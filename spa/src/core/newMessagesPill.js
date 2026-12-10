// A task keeps one button while the floating bar's destination changes.
import { writeScrollTop } from "./paintKeepingPlace.js";
import { clearTaskTimelineLanding, taskTimelineLandingTop } from "./taskTimelineReading.js";

export function mountNewMessagesPill(scroller, { toolbar, scrollEnd, unreadBelow, onLayout = () => {} }) {
  const { ownerDocument } = scroller;
  const view = ownerDocument.defaultView;
  const dock = ownerDocument.createElement("div");
  dock.className = "new-messages-dock";
  const button = ownerDocument.createElement("button");
  button.className = "timeline-edge-pill";
  button.type = "button";
  dock.append(button);
  let observedContent = null;

  function update() {
    if (!dock.isConnected) return;
    const unread = unreadBelow();
    const atEnd = scrollEnd() - scroller.scrollTop <= 1;
    const hidden = !observedContent?.getClientRects().length || (atEnd && !unread.length);
    const label = unread.length ? `Jump to unread (${unread.length})` : "Jump to bottom";
    if (button.textContent !== label) button.textContent = label;
    if (dock.hidden !== hidden) dock.hidden = hidden;
  }

  button.addEventListener("click", () => {
    const first = unreadBelow()[0];
    if (first) writeScrollTop(scroller, taskTimelineLandingTop(scroller, first));
    else {
      clearTaskTimelineLanding(scroller);
      writeScrollTop(scroller, scrollEnd());
    }
    update();
  });

  let animationFrame = null;
  function layoutChanged() {
    if (animationFrame !== null) return;
    animationFrame = view.requestAnimationFrame(() => {
      animationFrame = null;
      update();
      onLayout();
    });
  }

  const observer = view.ResizeObserver && new view.ResizeObserver(layoutChanged);
  function sync() {
    const parent = toolbar();
    if (!parent) return;
    const content = scroller.querySelector(".task-timeline");
    if (observedContent !== content) {
      observedContent = content;
      observer?.disconnect();
      observer?.observe(scroller);
      if (content) observer?.observe(content);
      const bar = parent.closest("[data-task-comment-bar]");
      if (bar) observer?.observe(bar);
    }
    if (dock.parentElement !== parent) parent.append(dock);
    update();
  }

  scroller.addEventListener("scroll", layoutChanged, { passive: true });
  view.addEventListener("resize", layoutChanged);
  return {
    sync, update,
    dispose() {
      scroller.removeEventListener("scroll", layoutChanged);
      view.removeEventListener("resize", layoutChanged);
      observer?.disconnect();
      view.cancelAnimationFrame(animationFrame);
      dock.remove();
    },
  };
}
