// A notice can live beyond the page that posted it. A press can also settle
// after its page is gone, with project names in the result or error details.
import { dismissAllNotices, notifyError } from "./notify.js";
import { subscribeSpaceView } from "./spaceView.js";

let generation = 0;
subscribeSpaceView(({ switched, removed }) => {
  if (!switched && !removed) return;
  generation += 1;
  if (typeof document !== "undefined") dismissAllNotices();
});

/** Capture before starting an operation. Its result still updates the cache. */
export function noticeInThisSpace(post) {
  const started = generation;
  return (...args) => {
    if (generation === started) return post(...args);
  };
}

export const spaceErrorNotice = () => noticeInThisSpace(notifyError);
