// The task's own message, first in its conversation (#467): who filed it and
// when, what they wrote and what they attached.
//
// It is the full page's body: the same markup (core/trackerTaskRender.js), the
// same fold for a long one (core/taskBodyDisclosure.js), the same editor and
// the same checklist writes. The transcript paints it (core/
// taskChatTranscript.js), because it stands above the comments and a change to
// its height must leave the reader on the line they were reading.

import { patchInnerHtml } from "./domPatch.js";
import { patchParts } from "./partPatch.js";
import { subscribeCache } from "./localCache.js";
import { notifyError } from "./notify.js";
import { followConversation, paintKeepingPlace } from "./paintKeepingPlace.js";
import { messageOf } from "./text.js";
import { createTaskBodyDisclosure } from "./taskBodyDisclosure.js";
import { createTaskBodyEditor } from "./taskBodyEditor.js";
import { createTaskBodyWrites } from "./taskBodyWrites.js";
import { readTaskChecklistSupport, taskChecklistSupportAddress } from "./taskChecklistSupport.js";
import { taskChatMessageHeadHtml } from "./taskChatRender.js";
import { taskMessageParts } from "./trackerTaskRender.js";

const READING = followConversation();
const CHECKBOX = "input[data-task-index]";

/** Folding from above the reader's line leaves that line where it is. */
function keepFolding(paintBody, toggle) {
  const scroller = toggle.closest("[data-task-chat-scroll]");
  if (toggle.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) paintBody();
  else paintKeepingPlace(scroller, paintBody, { opening: () => false, policy: READING });
}

/** `state` is the chat's own; `refresh()` reads the task again; `onChange()`
 *  asks for a repaint. */
export function createTaskChatMessage(host, state, { readOnly, refresh, onChange }) {
  const scroller = host.querySelector("[data-task-chat-scroll]");
  const region = host.querySelector("[data-task-chat-message]");
  const card = region.firstElementChild;
  const head = region.querySelector("[data-task-chat-message-head]");
  const content = region.querySelector("[data-task-chat-message-content]");
  const held = new Map();
  let supported = false;

  const writes = createTaskBodyWrites({
    deviceId: state.deviceId, projectId: state.projectId, taskId: state.taskId,
    call: (...args) => state.callRpc(...args), refresh,
    onPending: () => { if (!state.disposed) syncControls(); },
    onFailure: (error) => {
      if (state.disposed) return;
      if (error?.code === "stale_body") notifyError("This task changed elsewhere; reloaded it.");
      else notifyError("Could not save this checklist", messageOf(error));
    },
  });
  const disclosure = createTaskBodyDisclosure(scroller, state, keepFolding);
  const editor = createTaskBodyEditor(region, {
    onEditing: disclosure.setEditing,
    readBody: () => state.task?.body, readRefs: () => state.task?.secrets,
    refresh, supported: () => supported, busy: writes.busy, save: writes.save,
  });
  editor.wire();

  const said = (task) => Boolean(task && (task.body || task.attachments?.length || task.secrets?.length));
  const shown = () => said(state.task) || editor.editing();

  function syncControls() {
    editor.sync();
    region.hidden = !shown();
    region.querySelectorAll(CHECKBOX).forEach((input) => { input.disabled = !supported || writes.busy(); });
  }

  async function tick(input) {
    const source = state.task?.body;
    const { checked } = input;
    const saved = !readOnly() && await writes.press(Number(input.dataset.taskIndex), checked, source);
    if (!saved && input.isConnected && state.task?.body === source) input.checked = !checked;
  }
  const onTick = (event) => { if (event.target.matches(CHECKBOX)) void tick(event.target); };
  region.addEventListener("change", onTick);

  async function readSupport() {
    const next = await readTaskChecklistSupport(state.deviceId);
    if (state.disposed || next === supported) return;
    supported = next;
    onChange();
  }
  const stop = subscribeCache(taskChecklistSupportAddress(state.deviceId), () => void readSupport());
  void readSupport();

  return {
    shown,
    canEdit: editor.canEdit,
    edit(opener) {
      if (readOnly()) return;
      region.hidden = false; // the field takes focus as it opens
      editor.open(opener);
      syncControls();
    },
    /** Paint what `state.task` says. Answers whether its files were redrawn. */
    paint(context) {
      const { task } = state;
      if (!task) return false;
      card.classList.toggle("task-chat-user-body", task.created_by?.kind === "user");
      patchInnerHtml(head, taskChatMessageHeadHtml(task, context));
      const painted = patchParts(content, held, said(task) ? taskMessageParts(task, context) : []);
      syncControls();
      disclosure.sync(content.querySelector("[data-task-body-disclosure]"), true);
      return painted.length > 0;
    },
    dispose() {
      stop();
      region.removeEventListener("change", onTick);
      disclosure.dispose();
      editor.dispose();
      writes.dispose();
    },
  };
}
