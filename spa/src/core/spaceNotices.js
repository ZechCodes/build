// A notice can live beyond the page that posted it. A press can also settle
// after its page is gone, with project names in the result or error details.
import { dismissAllNotices, notifyError } from "./notify.js";
import { spaceStillCurrent, subscribeSpaceView } from "./spaceView.js";

subscribeSpaceView(({ switched, removed }) => {
  if (!switched && !removed) return;
  if (typeof document !== "undefined") dismissAllNotices();
});

/** Capture before starting an operation. Its result still updates the cache. */
export function noticeInThisSpace(post) {
  const current = spaceStillCurrent();
  return (...args) => {
    if (current()) return post(...args);
  };
}

export const spaceErrorNotice = () => noticeInThisSpace(notifyError);
