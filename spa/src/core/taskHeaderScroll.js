const GESTURE_PX = 12;
const INPUT_WINDOW_MS = 160;
const SCROLL_KEYS = new Map([
  ["ArrowUp", -1], ["PageUp", -1], ["Home", -1],
  ["ArrowDown", 1], ["PageDown", 1], ["End", 1],
]);

// Keep the expanded layout measurable while it is faded out. The CSS
// reserves that full height independently of the visible, sticky header.
function measureHeader(head, content, row, parent, compactContent) {
  const expanded = content.getBoundingClientRect().height;
  const style = getComputedStyle(content);
  const compactRow = Math.max(row.getBoundingClientRect().height, compactContent.getBoundingClientRect().height);
  const compact = compactRow + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  head.style.setProperty("--task-head-full", `${expanded}px`);
  head.style.setProperty("--task-head-compact", `${compact}px`);
  head.style.setProperty("--task-head-parent-height", `${parent.getBoundingClientRect().height}px`);
  return expanded;
}

function watchScrollbar(scroller) {
  const view = scroller.ownerDocument.defaultView;
  let pointerId = null;
  const start = (event) => {
    if (!event.isTrusted || event.button !== 0 || event.target !== scroller) return;
    const left = scroller.getBoundingClientRect().left + scroller.clientLeft;
    if (event.clientX < left || event.clientX >= left + scroller.clientWidth) pointerId = event.pointerId;
  };
  const end = (event) => {
    if (event.pointerId === pointerId) pointerId = null;
  };
  scroller.addEventListener("pointerdown", start);
  view.addEventListener("pointerup", end);
  view.addEventListener("pointercancel", end);
  return {
    active: () => pointerId !== null,
    dispose() {
      scroller.removeEventListener("pointerdown", start);
      view.removeEventListener("pointerup", end);
      view.removeEventListener("pointercancel", end);
    },
  };
}

export function createTaskHeaderScroll(scroller, beforeToggle, onLayout) {
  const view = scroller.ownerDocument.defaultView;
  let mounted, previousTop = scroller.scrollTop;
  let inputUntil = 0, inputDirection = 0, direction = 0, travel = 0, touchY = null;
  const passive = { passive: true };
  const scrollbar = watchScrollbar(scroller);
  const discardIntent = () => { inputDirection = direction = travel = 0; };
  const noteInput = (delta) => {
    inputDirection = Math.sign(delta);
    inputUntil = view.performance.now() + INPUT_WINDOW_MS;
  };
  const wheel = (event) => {
    if (event.isTrusted && !event.defaultPrevented && !event.ctrlKey) noteInput(event.deltaY);
  };
  const key = (event) => {
    if (event.defaultPrevented || !event.isTrusted || event.target.closest("input, textarea, select, [contenteditable=true]")) return;
    const delta = event.key === " " ? (event.shiftKey ? -1 : 1) : SCROLL_KEYS.get(event.key);
    if (delta) noteInput(delta);
  };
  const touchStart = (event) => { touchY = event.touches[0]?.clientY ?? null; };
  const touchMove = (event) => {
    if (!event.isTrusted || touchY === null || event.touches.length !== 1) return;
    const next = event.touches[0].clientY;
    noteInput(touchY - next);
    touchY = next;
  };

  function serveGesture(delta) {
    const next = Math.sign(delta);
    if (!scrollbar.active() && (view.performance.now() > inputUntil || inputDirection !== next)) {
      direction = travel = 0;
      return false;
    }
    travel = Math.abs(delta) + (direction === next ? travel : 0);
    direction = next;
    return travel >= GESTURE_PX;
  }

  function scroll() {
    const top = scroller.scrollTop;
    const before = previousTop;
    previousTop = top;
    const delta = top - before;
    if (!mounted || !delta) return;
    const gesture = serveGesture(delta);
    const threshold = mounted.expanded() + GESTURE_PX;
    if (top <= 0 || (gesture && delta < 0)) mounted.setCollapsed(false);
    if (top > threshold && delta > 0 && (gesture || before <= threshold)) mounted.setCollapsed(true);
  }

  const events = { wheel, keydown: key, touchstart: touchStart, touchmove: touchMove, click: discardIntent, scroll };
  for (const [name, handler] of Object.entries(events)) scroller.addEventListener(name, handler, passive);

  function unmount() {
    mounted?.dispose();
    mounted = null;
    discardIntent();
  }

  return {
    mount(head) {
      unmount();
      previousTop = scroller.scrollTop;
      mounted = mountHeaderMetrics(scroller, head, beforeToggle, onLayout);
    },
    // The first visible frame of a deep link or unread opening already uses
    // the compact height. Report a change so the unread boundary can reland.
    land() {
      discardIntent();
      previousTop = scroller.scrollTop;
      if (mounted && previousTop > mounted.expanded() + GESTURE_PX) return mounted.setCollapsed(true, true);
      return false;
    },
    unmount,
    dispose() {
      unmount();
      scrollbar.dispose();
      for (const [name, handler] of Object.entries(events)) scroller.removeEventListener(name, handler);
    },
  };
}

function mountHeaderMetrics(scroller, head, beforeToggle, onLayout) {
  const content = head.querySelector(".task-head-content");
  const row = head.querySelector(".task-head-row");
  const parent = head.querySelector("[data-task-head-parent]");
  const compact = head.querySelector(".task-head-compact");
  const details = [...head.querySelectorAll("[data-task-head-detail]")];
  const view = scroller.ownerDocument.defaultView;
  let expanded = 0;
  function measure() { expanded = measureHeader(head, content, row, parent, compact); }
  const measureVisible = () => {
    scroller.style.setProperty("--task-page-head-height", `${head.getBoundingClientRect().height}px`);
    onLayout();
  };
  let frame = null;
  const measureLater = () => {
    if (frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      measure();
    });
  };
  const observer = view.ResizeObserver && new view.ResizeObserver(measureLater);
  const visibleObserver = view.ResizeObserver && new view.ResizeObserver(measureVisible);
  observer?.observe(content);
  observer?.observe(row);
  observer?.observe(parent);
  observer?.observe(compact);
  visibleObserver?.observe(head);
  measure();
  head.dataset.taskHeadScroll = "";
  measureVisible();

  const setCollapsed = (collapsed, instant = false) => {
    if (head.hasAttribute("data-collapsed") === collapsed) return false;
    beforeToggle(collapsed);
    head.toggleAttribute("data-task-head-instant", instant);
    head.toggleAttribute("data-collapsed", collapsed);
    details.forEach((section) => { section.inert = collapsed; });
    compact.inert = !collapsed;
    if (instant) {
      measureVisible();
      head.removeAttribute("data-task-head-instant");
    }
    return true;
  };
  return {
    expanded: () => expanded,
    setCollapsed,
    dispose() {
      observer?.disconnect();
      visibleObserver?.disconnect();
      view.cancelAnimationFrame(frame);
      scroller.style.removeProperty("--task-page-head-height");
    },
  };
}
