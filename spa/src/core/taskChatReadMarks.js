// The task conversation's read marks (#1665, under #1661).
//
// What the reader has had on screen is marked read with `tasks.read_through`,
// the verb the full task page uses, through the same viewport reader
// (core/taskTimelineReading.js): a mark only ever covers a run of rows that
// were actually shown, so nothing unread is skipped by scrolling past it.
//
// A mark is also the user being here, so one is sent only when all of these
// hold: the bridge carries watching, the window is visible and focused
// (core/readerPresence.js), the shell says the chat's face is the one showing
// (`shown`), and the transcript has finished landing where it opens.
//
// An item stands for every row it draws: a closed run of actions on screen
// has shown its count, which is all the chat says about them until opened.

import { onBridgeGreeted } from "./changeEvents.js";
import { carriesWatching } from "./trackerWatch.js";
import { onReaderReturns, readerIsHere } from "./readerPresence.js";
import { createTaskViewportRead } from "./taskTimelineReading.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { captureTaskAction, dispatchTaskAction } from "./taskActionDispatch.js";

const READ_THROUGH = "tasks.read_through";

const CHAT_READING = Object.freeze({
  viewport: (scroller) => {
    const { top, bottom } = scroller.getBoundingClientRect();
    return { top, bottom };
  },
  entries: (scroller) => [...scroller.querySelectorAll("[data-task-chat-rows]")],
  keysOf: (element) => element.dataset.taskChatRows.split(" ").filter(Boolean),
});

/**
 * `timeline()` answers `{ task, rows, partial, head }` for what is painted, or
 * null before there is a task. `ready()` is whether the transcript has landed.
 */
export function createTaskChatReadMarks(state, { scroller, timeline, ready, shown }) {
  const view = scroller.ownerDocument.defaultView;
  const readViewport = createTaskViewportRead(scroller, CHAT_READING);
  let canMark = carriesWatching(state.deviceId);
  let markedThrough = null;
  let pending = false;
  let frame = null;

  const readerSeesIt = () => readerIsHere() && shown() && ready();

  function sendMark(through) {
    const authority = captureTaskAction(state);
    markedThrough = through;
    pending = true;
    const send = () => dispatchTaskAction(authority, READ_THROUGH, { task_id: authority.taskId, event_id: through }, through);
    void wrapTaskMutationCall(state.deviceId, READ_THROUGH, send).then(() => {
      pending = false;
      schedule();
    }, () => {
      pending = false;
      markedThrough = null;
    });
  }

  function mark() {
    const reading = timeline();
    if (!reading || !readerSeesIt()) return;
    const through = readViewport(reading, markedThrough);
    if (through && canMark && !pending) sendMark(through);
  }

  function schedule() {
    if (state.disposed || frame !== null) return;
    frame = view.requestAnimationFrame(() => {
      frame = null;
      mark();
    });
  }

  scroller.addEventListener("scroll", schedule, { passive: true });
  const stopWaitingForReader = onReaderReturns(schedule);
  const stopGreeting = onBridgeGreeted((deviceId) => {
    if (state.disposed || deviceId !== state.deviceId) return;
    canMark = carriesWatching(state.deviceId);
    schedule();
  });

  return {
    schedule,
    dispose() {
      scroller.removeEventListener("scroll", schedule);
      if (frame !== null) view.cancelAnimationFrame(frame);
      stopWaitingForReader();
      stopGreeting();
    },
  };
}
