// The task keeps one jump button as its destination changes.
import { readingBottom, writeScrollTop } from "./paintKeepingPlace.js";
import { clearTaskTimelineLanding, taskTimelineLandingTop } from "./taskTimelineReading.js";

export function mountChatUnreadPill(scroller, { content, count, jump }) {
  function unreadBelow() {
    const first = content()?.querySelector(".thread-unread-line, [data-task-chat-unread]");
    const below = first && first.getBoundingClientRect().top >= readingBottom(scroller);
    return { first, count: below ? count() : 0 };
  }
  return mountNewMessagesPill(scroller, { toolbar: () => scroller, content, unreadBelow, jump });
}

// Task pages keep their existing bottom jump when there is no unread
// destination. In chat the dock is the last, zero-height child of the list.
export function mountNewMessagesPill(scroller, {
  toolbar, scrollEnd, unreadBelow, onLayout = () => {},
  content: timeline = () => scroller.querySelector(".task-timeline"),
  jump = first => writeScrollTop(scroller, taskTimelineLandingTop(scroller, first)),
}) {
  const { ownerDocument } = scroller;
  const view = ownerDocument.defaultView;
  const dock = ownerDocument.createElement("div");
  dock.className = "new-messages-dock";
  const button = ownerDocument.createElement("button");
  button.className = "timeline-edge-pill";
  button.type = "button";
  dock.hidden = true;
  dock.append(button);
  let observedContent = null;

  function update() {
    if (!dock.isConnected) return;
    const { count } = unreadBelow();
    const atEnd = !scrollEnd || scrollEnd() - scroller.scrollTop <= 1;
    const hidden = !observedContent?.getClientRects().length || (atEnd && !count);
    const label = count ? `Jump to unread (${count})` : "Jump to bottom";
    if (button.textContent !== label) {
      button.textContent = label;
      button.title = label;
      if (count) button.dataset.unread = String(count);
      else delete button.dataset.unread;
    }
    if (dock.hidden !== hidden) dock.hidden = hidden;
  }

  button.addEventListener("click", () => {
    const { first, count } = unreadBelow();
    if (count) jump(first);
    else if (scrollEnd) {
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
    const content = timeline();
    if (observedContent !== content) {
      observedContent = content;
      observer?.disconnect();
      observer?.observe(scroller);
      if (content) observer?.observe(content);
      observer?.observe(parent);
    }
    if (dock.parentElement !== parent) {
      if (parent === scroller) parent.append(dock);
      else parent.prepend(dock);
    }
    update();
  }

  scroller.addEventListener("scroll", layoutChanged, { passive: true });
  view.addEventListener("resize", layoutChanged);
  return {
    scroller, sync, update,
    dispose() {
      scroller.removeEventListener("scroll", layoutChanged);
      view.removeEventListener("resize", layoutChanged);
      observer?.disconnect();
      view.cancelAnimationFrame(animationFrame);
      dock.remove();
    },
  };
}
