// Where a reader was in a task's conversation, kept for the next time they
// open it (#1670, under #1661).
//
// The place is a message and how far its top edge stood below the top of the
// reading pane, never a scroll offset: the same message is found again when
// the column is another width, the text another size, or more history has been
// read above it. A reader who was at the end is put back at the end.
//
// Coming back is still an opening, so the place is handed to the transcript's
// opening (core/openingPosition.js) as where to land. Everything an opening
// already does therefore holds: reading is reported only once it has landed,
// the landing is repeated while the layout settles, and the first touch,
// wheel or key gives the place back to the reader.
//
// The place gives way to anything said while the reader was away: a visit
// whose Unread line stands before something newer than all they left behind
// opens at that line, as it always has. An Unread line they had already left
// behind does not pull them back to it, and no read mark is sent for what
// stands above the place.

import { isAtBottom } from "./paintKeepingPlace.js";
import { taskUnreadKey } from "./trackerUnread.js";

const ROWS = "[data-task-chat-rows]";
/** How long after the last scroll event the place is taken. */
const KEEP_AFTER_SCROLL_MS = 150;

const quoted = (value) => `"${value.replace(/["\\\n\r\f]/g, (character) => `\\${character.codePointAt(0).toString(16)} `)}"`;
const holding = (rowKey) => `[data-task-chat-rows~=${quoted(rowKey)}]`;

/** How far `element`'s top edge stands below the pane's, in layout pixels: the
 *  pane can be scaled while its panel opens. */
function topWithin(scroller, element) {
  const viewport = scroller.getBoundingClientRect();
  const scale = scroller.offsetHeight && viewport.height ? viewport.height / scroller.offsetHeight : 1;
  return (element.getBoundingClientRect().top - viewport.top) / scale;
}

/** The first item with any of itself at or below the pane's top edge. */
function itemBeingRead(scroller) {
  const top = scroller.getBoundingClientRect().top;
  return [...scroller.querySelectorAll(ROWS)].find((element) => element.getBoundingClientRect().bottom > top) || null;
}

const latestKey = (rows) => rows.reduce((latest, row) => {
  const key = taskUnreadKey(row.key);
  return key !== null && key > latest ? key : latest;
}, "");

/** Whether the visit's Unread line stands before something the reader had not
 *  been shown the existence of when they left. */
const saidWhileAway = (boundary, place) => boundary !== null && !(place.through && boundary <= place.through);

const backTo = (place) => (scroller, element) => {
  const wanted = scroller.scrollTop + topWithin(scroller, element) - place.offset;
  return Math.max(0, Math.min(wanted, scroller.scrollHeight - scroller.clientHeight));
};

/**
 * `session` is the task's memory (core/taskChatSession.js). `state` carries
 * `rows` and `readRows`, `visit` the Unread boundary. `landed()` is whether
 * the transcript has finished finding where it opens: before that, what the
 * scroller shows is not yet anywhere the reader chose.
 */
export function createTaskChatPlace(scroller, { session, state, visit, landed }) {
  // What the reader left, read once: the visit opens against that, not against
  // what this mount keeps of itself along the way.
  const left = session.place();
  let timer = null;

  function keep() {
    if (!landed() || scroller.clientHeight <= 0) return;
    const item = itemBeingRead(scroller);
    if (!item) return;
    session.keepPlace({
      atEnd: isAtBottom(scroller),
      rowKey: item.dataset.taskChatRows.split(" ").find(Boolean) || null,
      offset: topWithin(scroller, item),
      through: latestKey(state.readRows),
    });
  }

  // A panel that is no longer laid out when the chat is taken down has nothing
  // to measure, so the place is also taken as the reader comes to rest.
  const onScroll = () => {
    clearTimeout(timer);
    timer = setTimeout(keep, KEEP_AFTER_SCROLL_MS);
  };
  scroller.addEventListener("scroll", onScroll, { passive: true });

  return {
    /** Where an opening paint lands: `standard` unless the reader has a place
     *  here to come back to. Options for `followConversation`. */
    opensAt(standard) {
      if (!left || saidWhileAway(visit.boundary(), left)) return standard;
      if (left.atEnd) return {};
      if (!state.rows.some((row) => row.key === left.rowKey)) return standard;
      return { unreadSelector: holding(left.rowKey), unreadTop: backTo(left) };
    },
    dispose() {
      clearTimeout(timer);
      scroller.removeEventListener("scroll", onScroll);
      keep();
    },
  };
}
