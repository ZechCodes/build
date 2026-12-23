// What stands at the top of a held conversation once there is nothing above
// it to show (#368).
//
// A conversation's first item takes sequence 1, so a window that starts there
// is whole and needs no words. One that starts later was either pruned by the
// bridge's history limit or cut short with no way to ask for the rest, and the
// two used to look exactly like a natural start. Only the bridge's own
// retained floor (core/threadRetention.js) says messages were removed. Without
// it the reader is offered a check, which is the ordinary older-page read made
// once more, and what it found is kept on the record for the floor it asked
// about.

import { isProvisionalItem, threadPageFloor } from "./thread.js";

const noteEntry = (key, text) => ({ key, html: `<div class="thread-history-note">${text}</div>` });

/** Each state's row, or none, and whether it offers the check. */
export const HISTORY_START = {
  quiet: { key: "", entry: null },
  removed: { key: "removed", entry: noteEntry("history-removed", "Older messages were removed by the chat history limit.") },
  noneStored: { key: "none", entry: noteEntry("history-none", "No earlier messages are stored.") },
  unchecked: {
    key: "unchecked",
    offersCheck: true,
    entry: {
      key: "history-check",
      html: '<button type="button" class="thread-earlier" data-history-check>Check for earlier messages</button>',
    },
  },
};

/** Where the window starts, or 0 while that says nothing: more is known to be
 *  above it, or its first item is the reader's own unsent message. */
function settledFloor(window) {
  const first = window?.items?.[0];
  if (!first || window.olderItemsRemain || isProvisionalItem(first)) return 0;
  return Number(threadPageFloor(window.items, window.activityDigests)) || 0;
}

export function historyStartOf(window) {
  const floor = settledFloor(window);
  if (floor <= 1) return HISTORY_START.quiet;
  const start = Number(window.historyStartSequence || 0);
  const checked = window.historyCheckedFrom === floor;
  if (start > 1 && (floor <= start || checked)) return HISTORY_START.removed;
  return checked ? HISTORY_START.noneStored : HISTORY_START.unchecked;
}

/** What an older page adds to the record it was folded into: that nothing was
 *  stored before the floor it was asked about, which only an empty answer
 *  saying so proves. */
export const historyCheckOf = (page, beforeSequence) =>
  page.has_more === false && !page.items?.length ? { historyCheckedFrom: beforeSequence } : {};
