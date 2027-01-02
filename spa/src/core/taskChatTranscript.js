// The task conversation's transcript, painted (#1665, under #1661).
//
// One element per item, matched by key (core/patchList.js): a cache write
// changes the items that say something new and leaves every other element
// where it is, so nothing replays, a run the reader opened stays the element
// it was, and the browser's own scroll position has something to hold on to.
//
// Where the reader is, is theirs. The first paint with items lands at the
// Unread divider, or at the end when everything is read
// (core/openingPosition.js); after that a paint only follows a reader who is
// already at the end, and otherwise puts back the line they were reading
// (core/paintKeepingPlace.js). Earlier messages arriving above keep the same
// message under the reader's eye. A reader who left this task for another and
// came back opens where they were (core/taskChatPlace.js).

import { watchTimeUpdates } from "./timeUpdates.js";
import { refreshChatTimes } from "./chatPresentation.js";
import { watchArrivals } from "./chatArrival.js";
import { patchList, rekeyEntry } from "./patchList.js";
import { chatStopsShort, followConversation, paintKeepingPlace, wireReaderMotion } from "./paintKeepingPlace.js";
import { createOpeningPosition } from "./openingPosition.js";
import { mountChatUnreadPill } from "./newMessagesPill.js";
import { keepEndInView } from "./keepEndInView.js";
import { createTaskAttachmentTiles } from "./taskAttachmentTiles.js";
import { withTaskAnswers } from "./taskAnswerRows.js";
import { taskChatItems } from "./taskChatModel.js";
import { projectBadgeSignature } from "./environmentIdentity.js";
import { taskChatItemHtml } from "./taskChatRender.js";
import { createTaskChatPlace } from "./taskChatPlace.js";

const isReply = (row) => row.matches(".task-chat-message");
const AT_TASK_MESSAGE = Object.freeze({ unreadSelector: null, fallbackToStart: true });
const AT_UNREAD_LINE = Object.freeze({ unreadSelector: "[data-task-chat-unread]" });
const KEYED = Object.freeze({ keyOf: (entry) => entry.key, render: (entry) => entry.html, signatureOf: (entry) => entry.html });
const READING = followConversation();
const READING_WITH_EARLIER = followConversation({ olderItemsPrepended: true });
const CLOCK_BUCKET_MS = 30_000;

function sameValues(left, right) {
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length
    && entries.every(([key, value]) => Object.hasOwn(right, key) && right[key] === value);
}

function sameDrawnContext(left, right) {
  return left.projectName === right.projectName
    && projectBadgeSignature(left.projectBadge) === projectBadgeSignature(right.projectBadge)
    && left.pendingRows === right.pendingRows
    && left.outgoing.rows === right.outgoing.rows
    && left.taskSecrets === right.taskSecrets
    && sameValues(left.agentLabels, right.agentLabels)
    && sameValues(left.agentProviders, right.agentProviders);
}

/** Whether this paint says anything the last one did not, and remember it. */
function tookChange(painted, entries) {
  const same = painted.size === entries.length && entries.every((entry) => painted.get(entry.key) === entry.html);
  if (same) return false;
  painted.clear();
  entries.forEach((entry) => painted.set(entry.key, entry.html));
  return true;
}

/**
 * `state` carries what is painted: `task`, `rows`, `cursor`. `visit` is the
 * read boundary for this visit. `context()` answers the render context.
 * `onSettled()` is told when the transcript has landed and reading can be
 * reported again. `session` is what the task remembers between mounts.
 * `message` is the task's own (core/taskChatMessage.js), painted with the rest.
 */
export function createTaskChatTranscript(host, state, { visit, context, shown, onSettled, session, message }) {
  const scroller = host.querySelector("[data-task-chat-scroll]");
  const content = host.querySelector("[data-task-chat-content]");
  const list = host.querySelector("[data-task-chat-transcript]");
  const empty = host.querySelector("[data-task-chat-empty]");
  const earlier = host.querySelector("[data-task-chat-earlier]");
  const painted = new Map();
  let lastDrawn = null;
  const files = createTaskAttachmentTiles({
    deviceId: state.deviceId, taskId: state.taskId, call: (...args) => state.callRpc(...args), root: () => content,
  });
  const clocks = watchTimeUpdates(() => refreshChatTimes(content));
  clocks.setVisible(shown());
  wireReaderMotion(scroller);
  // A late relations bar changes the spacer above the first message.
  // While we hold a line, only the landing should compensate for that.
  const syncAnchor = () => scroller.classList.toggle("task-opening-position", opening.holding());
  const opening = createOpeningPosition(() => { syncAnchor(); onSettled(); }, () => paint());
  const pill = mountChatUnreadPill(scroller, {
    content: () => content, count: visit.count,
    jump(line) { opening.jumpToUnread(line); syncAnchor(); },
  });
  const reading = createTaskChatPlace(scroller, { session, state, visit, landed: () => !opening.waiting() });
  // An opening keeps its own landing as the pane settles. Everything fitting for
  // a moment, before the header has its controls, is not a reader at the end.
  const stopKeepingEnd = keepEndInView(scroller, () => !opening.waiting() && !opening.holding());

  // A saved place is only an opening target. A reply arriving at the
  // end follows the new line, even after a return to this task.
  function opensAt(landing) {
    if (landing.arrival) return AT_UNREAD_LINE;
    if (visit.pending()) return AT_TASK_MESSAGE;
    return reading.opensAt(message.shown() && (visit.first() || !painted.size) ? AT_TASK_MESSAGE : AT_UNREAD_LINE);
  }

  function place(repaint, olderItemsPrepended, hasItems) {
    const landing = opening.prepare(scroller, {
      hasItems, target: visit.boundary(), followUnread: true, waitingForHistory: visit.pending() && !visit.first(),
    });
    if (landing.opening) {
      paintKeepingPlace(scroller, repaint, {
        opening: () => true, policy: followConversation({ ...landing, ...opensAt(landing) }),
      });
    } else {
      paintKeepingPlace(scroller, repaint, {
        opening: () => false, policy: olderItemsPrepended ? READING_WITH_EARLIER : READING,
      });
    }
    opening.painted(content);
    syncAnchor();
  }

  const hasContent = () => painted.size > 0 || message.shown();

  function reusePaint(ifChanged, { rows, boundary, clock, drawn }) {
    if (!ifChanged || lastDrawn?.rows !== rows || lastDrawn.boundary !== boundary || lastDrawn.clock !== clock) return false;
    if (!sameDrawnContext(lastDrawn.drawn, drawn)) return false;
    if (opening.active()) place(() => {}, false, hasContent());
    return true;
  }

  /** `inPlace` is a repaint the reader asked for where they are (a run opened
   *  or closed): the scroll position is left exactly as it is. */
  function paint({ olderItemsPrepended = false, inPlace = false, ifChanged = false } = {}, drawn = context()) {
    const now = Date.now();
    const { rows } = state;
    const boundary = visit.boundary();
    const inputs = { rows, boundary, clock: Math.floor(now / CLOCK_BUCKET_MS), drawn };
    // Feed publications only change speaker names and avatars, and most secret
    // form changes stay in the reply box. Cache, reference index and local
    // control changes have their own calls to paint.
    if (reusePaint(ifChanged, inputs)) return;
    const visible = withTaskAnswers([...rows, ...drawn.outgoing.rows, ...drawn.pendingRows], state);
    const items = taskChatItems(visible, { boundary, now });
    const markupContext = { ...drawn, now, stateOf: files.stateOf };
    const entries = items.map((item) => ({ key: item.key, html: taskChatItemHtml(item, markupContext) }));
    lastDrawn = inputs;
    const changed = tookChange(painted, entries);
    let filesChanged = changed;
    const repaint = () => {
      // A reply that landed keeps the element it was sent as.
      for (const [pendingKey, commentId] of drawn.outgoing.replaced) rekeyEntry(list, pendingKey, commentId);
      filesChanged = message.paint(markupContext) || filesChanged;
      if (inPlace || olderItemsPrepended || !shown()) return patchList(list, entries, KEYED);
      const arrivals = watchArrivals(list, isReply);
      patchList(list, entries, { ...KEYED, onEnter: arrivals.onEnter });
      arrivals.settle();
    };
    if (inPlace) repaint();
    else place(repaint, olderItemsPrepended, hasContent());
    empty.hidden = !state.task || hasContent();
    earlier.hidden = !state.cursor;
    if (filesChanged) files.wire();
    pill.sync();
  }

  return {
    scroller,
    paint,
    visibilityChanged() { clocks.setVisible(shown()); pill.sync(); },
    toEnd() { opening.toEnd(); syncAnchor(); },
    /** The computer answered, so files that were waiting for it can be read. */
    reachable: files.reachable,
    /** Whether the transcript is still finding where it opens. */
    landing: () => opening.waiting(),
    needsFoldedHistory: () => opening.holding() && chatStopsShort(scroller)
      && !!list.querySelector("[data-folded-opening]"),
    dispose() {
      clocks.dispose();
      pill.dispose();
      stopKeepingEnd();
      reading.dispose(); // while the opening can still say whether it landed
      opening.dispose();
      syncAnchor();
      files.dispose();
    },
  };
}
