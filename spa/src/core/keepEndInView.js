import { isAtBottom, readerIsMoving, writeScrollTop } from "./paintKeepingPlace.js";

/** Keep a reader who is at the end of `scroller` there while its own height
 *  changes: a reply box opening under it, a phone keyboard. A reader anywhere
 *  else is left where they are. `ready()` is whether the place is the reader's
 *  yet. Answers how to stop. */
export function keepEndInView(scroller, ready) {
  if (typeof ResizeObserver !== "function") return () => {};
  let { clientHeight } = scroller;
  const observer = new ResizeObserver(() => {
    const { scrollHeight, scrollTop } = scroller;
    const wasAtEnd = clientHeight > 0 && isAtBottom({ scrollHeight, scrollTop, clientHeight });
    ({ clientHeight } = scroller);
    if (wasAtEnd && clientHeight > 0 && ready() && !readerIsMoving(scroller)) writeScrollTop(scroller, scrollHeight);
  });
  observer.observe(scroller);
  return () => observer.disconnect();
}
