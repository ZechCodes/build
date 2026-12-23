// Reading back through a conversation until the reader can see it moved.
//
// The bridge pages a conversation by messages, and the panel draws rows: a
// whole page can fold into the run of past actions at the top, or be kept out
// by the detail level, and draw nothing new (#327). So one ask is a walk of
// pages rather than a single page, and this is the walk: what it reads and
// what counts as enough are the caller's.

/** How many pages one ask may read before it stops and leaves the button for
 *  another. Ten pages is 200 messages at the bridge's page size. */
export const OLDER_PAGES_PER_ASK = 10;

/** How a walk ended. */
export const WALK = {
  reached: "reached", // what was asked for is there
  exhausted: "exhausted", // the conversation has nothing older
  stalled: "stalled", // a page landed and the floor did not move
  capped: "capped", // the ask read as many pages as it may
  stopped: "stopped", // a read failed, or the reader went elsewhere
};

/**
 * Read older pages one at a time until `reached()`.
 *
 * - `readPage()`: reads and draws the page above the floor. False when it did
 *   not land, which ends the walk.
 * - `floor()`: the sequence the next page would be asked before. One that has
 *   not moved would be the same page again.
 * - `hasOlder()`: whether anything is left above it.
 * - `limit`: how many pages this ask may read.
 */
export async function walkOlderPages({ readPage, reached, floor, hasOlder, limit = OLDER_PAGES_PER_ASK }) {
  for (let pages = 0; pages < limit; pages += 1) {
    const before = floor();
    if (!await readPage()) return WALK.stopped;
    if (reached()) return WALK.reached;
    if (!hasOlder()) return WALK.exhausted;
    if (floor() === before) return WALK.stalled;
  }
  return WALK.capped;
}
