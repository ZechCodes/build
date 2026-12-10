import { autoGrow } from "./composer.js";

export function mountTaskCommentBar(scroller, bar, field) {
  const view = scroller.ownerDocument.defaultView;
  const visual = view.visualViewport;
  const fit = autoGrow(field);
  let column;
  let width;
  const measureBar = () => {
    const height = bar.getBoundingClientRect().height;
    scroller.style.setProperty("--task-comment-bar-height", `${height}px`);
  };

  // The visual viewport can shrink or pan independently of the task scroller.
  // Lift just the bar and keep the timeline's padding tied to its measured height.
  function placeBar() {
    if (!column) return;
    const pane = scroller.getBoundingClientRect();
    const bounds = column.getBoundingClientRect();
    const visibleBottom = visual ? visual.offsetTop + visual.height : view.innerHeight;
    const bottom = Math.min(pane.bottom, visibleBottom);
    bar.style.left = `${bounds.left}px`;
    bar.style.width = `${bounds.width}px`;
    bar.style.bottom = `${view.innerHeight - bottom}px`;
    bar.style.setProperty("--task-comment-viewport-height", `${visual?.height ?? view.innerHeight}px`);
    if (width !== bounds.width) {
      width = bounds.width;
      fit();
    }
    measureBar();
  }

  let frame;
  const observer = view.ResizeObserver && new view.ResizeObserver(() => {
    view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(placeBar);
  });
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
  view.addEventListener("resize", placeBar);
  visual?.addEventListener("resize", placeBar);
  visual?.addEventListener("scroll", placeBar);

  return {
    sync, fit,
    dispose() {
      observer?.disconnect();
      view.cancelAnimationFrame(frame);
      view.removeEventListener("resize", placeBar);
      visual?.removeEventListener("resize", placeBar);
      visual?.removeEventListener("scroll", placeBar);
      scroller.style.removeProperty("--task-comment-bar-height");
      bar.remove();
    },
  };
}
