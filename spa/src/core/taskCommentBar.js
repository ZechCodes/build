import { autoGrow } from "./composer.js";
import { mountComposerExpansion } from "./composerExpansion.js";
import { writeScrollTop } from "./paintKeepingPlace.js";

export function mountTaskCommentBar(scroller, bar, field, scrollEnd) {
  const view = scroller.ownerDocument.defaultView;
  const visual = view.visualViewport;
  const fit = autoGrow(field);
  const expansion = mountComposerExpansion(field.form, {
    box: field.closest(".composer"), input: field, onChange: (open) => { if (open) fit(); },
  });
  const dock = bar.parentElement;
  let column;
  let width;
  let viewportHeight;
  let viewportBottom;
  let clearance;
  function measureClearance(keepEnd, obscuredPane) {
    const next = bar.getBoundingClientRect().height + obscuredPane;
    if (next === clearance) return;
    const followEnd = keepEnd && clearance !== undefined && Math.abs(scroller.scrollTop - scrollEnd()) <= 1;
    clearance = next;
    scroller.style.setProperty("--task-comment-clearance", `${next}px`);
    if (followEnd) writeScrollTop(scroller, scrollEnd());
  }

  // The visual viewport can shrink or pan independently of the task scroller.
  // Lift the bar and reserve the pane space hidden under it or the keyboard.
  function placeBar(viewportOnly) {
    if (!column) return;
    const height = visual?.height ?? view.innerHeight;
    const visibleBottom = (visual?.offsetTop ?? 0) + height;
    const viewportChanged = viewportHeight !== height || viewportBottom !== visibleBottom;
    if (viewportOnly && !viewportChanged) return;
    const pane = scroller.getBoundingClientRect();
    const bounds = column.getBoundingClientRect();
    const bottom = Math.min(pane.bottom, visibleBottom);
    dock.style.left = `${bounds.left}px`;
    dock.style.width = `${bounds.width}px`;
    dock.style.bottom = `${view.innerHeight - bottom}px`;
    bar.style.setProperty("--task-comment-viewport-height", `${height}px`);
    if (width !== bounds.width) {
      width = bounds.width;
      fit();
    }
    // Keyboard geometry can change the input's height cap. Preserve the
    // scroll position during that resize, even for a reader at the end.
    measureClearance(!viewportChanged, pane.bottom - bottom);
    viewportHeight = height;
    viewportBottom = visibleBottom;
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

  view.addEventListener("resize", schedulePlacement);
  visual?.addEventListener("resize", schedulePlacement);
  visual?.addEventListener("scroll", schedulePlacement);

  return {
    sync, fit,
    syncViewport: () => placeBar(true),
    dispose() {
      expansion.dispose();
      observer?.disconnect();
      view.cancelAnimationFrame(frame);
      view.removeEventListener("resize", schedulePlacement);
      visual?.removeEventListener("resize", schedulePlacement);
      visual?.removeEventListener("scroll", schedulePlacement);
      scroller.style.removeProperty("--task-comment-clearance");
      dock.remove();
    },
  };
}
