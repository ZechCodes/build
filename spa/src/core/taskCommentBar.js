import { autoGrow } from "./composer.js";
import { writeScrollTop } from "./paintKeepingPlace.js";

export function mountTaskCommentBar(scroller, bar, field, scrollEnd) {
  const view = scroller.ownerDocument.defaultView;
  const visual = view.visualViewport;
  const fit = autoGrow(field);
  let column;
  let width;
  let viewportHeight;
  let barHeight;
  function measureBar(keepEnd) {
    const height = bar.getBoundingClientRect().height;
    if (height === barHeight) return;
    const followEnd = keepEnd && barHeight !== undefined && Math.abs(scroller.scrollTop - scrollEnd()) <= 1;
    barHeight = height;
    scroller.style.setProperty("--task-comment-bar-height", `${height}px`);
    if (followEnd) writeScrollTop(scroller, scrollEnd());
  }

  // The visual viewport can shrink or pan independently of the task scroller.
  // Lift just the bar and keep the timeline's padding tied to its measured height.
  function placeBar() {
    if (!column) return;
    const pane = scroller.getBoundingClientRect();
    const bounds = column.getBoundingClientRect();
    const height = visual?.height ?? view.innerHeight;
    const visibleBottom = (visual?.offsetTop ?? 0) + height;
    const bottom = Math.min(pane.bottom, visibleBottom);
    bar.style.left = `${bounds.left}px`;
    bar.style.width = `${bounds.width}px`;
    bar.style.bottom = `${view.innerHeight - bottom}px`;
    bar.style.setProperty("--task-comment-viewport-height", `${height}px`);
    if (width !== bounds.width) {
      width = bounds.width;
      fit();
    }
    // Keyboard geometry can change the input's height cap. Preserve the
    // scroll position during that resize, even for a reader at the end.
    measureBar(viewportHeight === height);
    viewportHeight = height;
  }

  let frame = null;
  function schedulePlacement() {
    if (frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      placeBar();
    });
  }
  const observer = view.ResizeObserver && new view.ResizeObserver(schedulePlacement);
  function sync() {
    const next = [".task-timeline", ".task-page-main", ".task-page"]
      .map((selector) => scroller.querySelector(selector))
      .find((node) => node?.getClientRects().length);
    if (column !== next) {
      observer?.disconnect();
      column = next;
      for (const node of [scroller, bar, column]) if (node) observer?.observe(node, { box: "border-box" });
    }
    placeBar();
  }

  field.addEventListener("focus", fit);
  field.addEventListener("blur", fit);
  view.addEventListener("resize", schedulePlacement);
  visual?.addEventListener("resize", schedulePlacement);
  visual?.addEventListener("scroll", schedulePlacement);

  return {
    sync, fit,
    dispose() {
      observer?.disconnect();
      view.cancelAnimationFrame(frame);
      view.removeEventListener("resize", schedulePlacement);
      visual?.removeEventListener("resize", schedulePlacement);
      visual?.removeEventListener("scroll", schedulePlacement);
      scroller.style.removeProperty("--task-comment-bar-height");
      bar.remove();
    },
  };
}
