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
import { followConversation, paintKeepingPlace, wireReaderMotion } from "./paintKeepingPlace.js";
import { createOpeningPosition } from "./openingPosition.js";
import { keepEndInView } from "./keepEndInView.js";
import { createThreadState, wireThreadAttachments } from "./thread.js";
import { createTaskAttachmentBodies } from "./taskAttachmentBodies.js";
import { taskChatItems } from "./taskChatModel.js";
import { taskChatItemHtml } from "./taskChatRender.js";
import { createTaskChatPlace } from "./taskChatPlace.js";

const isReply = (row) => row.matches(".task-chat-message");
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

/** The files on a task's comments, through the conversation's own wiring so a
 *  refusal and a dropped wire are drawn the way they are everywhere else. */
function taskFiles(state, list) {
  const held = createThreadState({ ownerId: `task:${state.taskId}` });
  const bodies = createTaskAttachmentBodies({
    deviceId: state.deviceId, taskId: state.taskId, call: (...args) => state.callRpc(...args),
  });
  const load = async (path) => ({ ...await bodies.load(path), onBlob: () => void bodies.forget(path) });
  return { wire: () => wireThreadAttachments(list, load, held), dispose: () => bodies.dispose() };
}

/**
 * `state` carries what is painted: `task`, `rows`, `cursor`. `visit` is the
 * read boundary for this visit. `context()` answers the render context.
 * `onSettled()` is told when the transcript has landed and reading can be
 * reported again. `session` is what the task remembers between mounts.
 */
export function createTaskChatTranscript(host, state, { visit, context, shown, onSettled, session }) {
  const scroller = host.querySelector("[data-task-chat-scroll]");
  const list = host.querySelector("[data-task-chat-transcript]");
  const empty = host.querySelector("[data-task-chat-empty]");
  const earlier = host.querySelector("[data-task-chat-earlier]");
  const painted = new Map();
  let lastDrawn = null;
  const files = taskFiles(state, list);
  const clocks = watchTimeUpdates(() => refreshChatTimes(list));
  const visibilityChanged = () => clocks.setVisible(shown());
  visibilityChanged();
  wireReaderMotion(scroller);
  const opening = createOpeningPosition(() => onSettled(), () => paint());
  const reading = createTaskChatPlace(scroller, { session, state, visit, landed: () => !opening.waiting() });
  const stopKeepingEnd = keepEndInView(scroller, () => !opening.waiting());

  function place(repaint, olderItemsPrepended, hasItems) {
    const landing = opening.prepare(scroller, {
      hasItems, target: visit.boundary(), waitingForHistory: visit.pending() && !visit.first(),
    });
    if (landing.opening) {
      paintKeepingPlace(scroller, repaint, {
        opening: () => true, policy: followConversation({ ...landing, ...reading.opensAt(AT_UNREAD_LINE) }),
      });
    } else {
      paintKeepingPlace(scroller, repaint, {
        opening: () => false, policy: olderItemsPrepended ? READING_WITH_EARLIER : READING,
      });
    }
    opening.painted(list);
  }

  function reusePaint(ifChanged, { rows, boundary, clock, drawn }) {
    if (!ifChanged || lastDrawn?.rows !== rows || lastDrawn.boundary !== boundary || lastDrawn.clock !== clock) return false;
    if (!sameDrawnContext(lastDrawn.drawn, drawn)) return false;
    if (opening.active()) place(() => {}, false, painted.size > 0);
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
    const items = taskChatItems([...rows, ...drawn.outgoing.rows, ...drawn.pendingRows], { boundary, now });
    const markupContext = { ...drawn, now };
    const entries = items.map((item) => ({ key: item.key, html: taskChatItemHtml(item, markupContext) }));
    lastDrawn = inputs;
    const changed = tookChange(painted, entries);
    const repaint = () => {
      // A reply that landed keeps the element it was sent as.
      for (const [pendingKey, commentId] of drawn.outgoing.replaced) rekeyEntry(list, pendingKey, commentId);
      if (inPlace || olderItemsPrepended || !shown()) return patchList(list, entries, KEYED);
      const arrivals = watchArrivals(list, isReply);
      patchList(list, entries, { ...KEYED, onEnter: arrivals.onEnter });
      arrivals.settle();
    };
    if (inPlace) repaint();
    else place(repaint, olderItemsPrepended, items.length > 0);
    empty.hidden = !state.task || items.length > 0;
    earlier.hidden = !state.cursor;
    if (changed) files.wire();
  }

  return {
    scroller,
    paint,
    visibilityChanged,
    /** Whether the transcript is still finding where it opens. */
    landing: () => opening.waiting(),
    dispose() {
      clocks.dispose();
      stopKeepingEnd();
      reading.dispose(); // while the opening can still say whether it landed
      opening.dispose();
      files.dispose();
    },
  };
}
