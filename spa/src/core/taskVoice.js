// Voice messages on a task: the microphone, the recording and the primary
// button's part in it, for both of the task's reply boxes.
//
// A recording is sent as a comment of its own, with the files in the tray and
// without the words in the box: those stay a draft.

import { composerExpansionOf } from "./composerExpansion.js";
import { composerPartIds } from "./composer.js";
import { mountComposerVoice } from "./composerVoice.js";
import { primaryAction } from "./composerAction.js";
import { ICON_SEND, ICON_SQUARE } from "./icons.js";
import { notifyError } from "./notify.js";
import { deviceModelsAddress, watchSettingsRecord } from "./settingsRecords.js";
import { taskVoiceAvailability } from "./voiceAvailability.js";
import { releaseVoiceRecorder, voiceRecorderFor } from "./voiceRecordings.js";

/** The bridge's cap on one comment's attachments. */
const ATTACHMENTS_MAX = 10;
const STOP = "stop-recording";

/** Where each recording was uploaded. Kept past a view, like the recording:
 *  a failed comment must still be known as the one that carried it. */
const uploads = new WeakMap();

const readyFile = (descriptor) => ({
  name: descriptor.name, size: descriptor.size, mime: descriptor.mime, descriptor, status: "ready",
});

function paintButton(send, { action, label, disabled }) {
  if (send.dataset.action !== action) {
    // Only a change of icon moves; the first paint finds Send already there.
    if (send.dataset.action || action !== "send") {
      send.dataset.swapped = "";
      send.innerHTML = action === STOP ? ICON_SQUARE : ICON_SEND;
    }
    send.dataset.action = action;
  }
  send.disabled = disabled;
  if (send.title === label) return;
  send.title = label;
  send.setAttribute("aria-label", label);
}

/**
 * `state` is the mount's: `deviceId`, `projectId`, `projectKey`, `taskId`,
 * `task` and `feed()`. `upload`, `post(params, draft)` and `tray()` are the
 * box's own: its attachment upload, its comment and its attachments.
 * `queued(error)` says whether a comment that threw is still in the write
 * queue, which may yet deliver it. `recorder` is for tests.
 */
export function mountTaskVoice(form, { inputId, state, upload, post, tray, queued, onChange, recorder: given }) {
  const key = JSON.stringify([state.deviceId, state.projectId, state.taskId]);
  const recorder = given || voiceRecorderFor(key);
  const mic = form.querySelector(`#${composerPartIds(inputId).mic}`);
  let catalog = null;
  const availability = () => taskVoiceAvailability({
    catalog, feed: state.feed(), projectKey: state.projectKey, task: state.task,
  });
  const voice = mountComposerVoice(form, {
    ids: { input: inputId }, recorder, availability, onChange,
    expansion: composerExpansionOf(form.querySelector(`#${inputId}`)),
    upload: async (file, base64) => {
      const descriptor = await upload(file, base64);
      uploads.set(file, descriptor);
      return descriptor;
    },
    onError: (message) => { if (message) notifyError("Voice message", message); },
  });
  const models = watchSettingsRecord(deviceModelsAddress(state.deviceId), (value) => {
    catalog = value || null;
    voice.refresh();
    onChange();
  });

  /** Whether these attachments include the recording still held here. */
  const holds = (attachments = []) => {
    const file = recorder.state().recording?.file;
    const path = file && uploads.get(file)?.path;
    return Boolean(path) && attachments.some((one) => one.path === path);
  };

  /** A comment took the recording, and the files that went with it. A file
   *  added since then is not one of them. */
  const settle = (attachments) => {
    if (!holds(attachments)) return;
    const files = tray();
    const taken = new Set(attachments.map(({ path }) => path));
    if (files && !files.busy() && files.attachments().every(({ path }) => taken.has(path))) files.clear();
    voice.discard();
  };

  return {
    active: () => voice.phase() !== "idle",
    ready: () => voice.phase() === "ready",
    holds,
    landed: settle,
    recording: () => voice.phase() === "recording",
    stop: () => voice.stop(),
    /** Paint the primary button. `label` and `busy` are the box's own: what
     *  its Send is called, and whether it can send at all right now. */
    paintSend(send, { label, busy, hasText, hasAttachments, takesComments }) {
      mic.hidden = !takesComments;
      voice.refresh();
      const phase = voice.phase();
      const { enabled, reason } = availability();
      const blocked = phase === "ready" && !enabled;
      const next = primaryAction({ voice: phase, voiceBlocked: blocked, hasText, hasAttachments, agentRunning: false });
      const sends = next.action === "send";
      paintButton(send, {
        action: next.action,
        label: sends ? (blocked && reason) || label : next.label,
        disabled: next.disabled || (sends && busy),
      });
    },
    /** Send the recording with the tray's files, as a comment of its own. It
     *  is given up only once the comment is taken or queued. */
    async send() {
      const { enabled, reason } = availability();
      if (!enabled) throw new Error(reason);
      const files = tray()?.attachments() || [];
      if (files.length >= ATTACHMENTS_MAX) throw new Error(`A comment takes ${ATTACHMENTS_MAX} files. Remove one to send the recording.`);
      const attachments = [...files, await voice.attachment()];
      const draft = { body: "", attachments, files: attachments.map(readyFile) };
      try {
        const result = await post({ task_id: state.taskId, body: "", attachments }, draft);
        settle(attachments);
        return result;
      } catch (error) {
        if (queued(error)) settle(attachments);
        throw error;
      }
    },
    dispose() {
      models.dispose();
      voice.dispose();
      releaseVoiceRecorder(key);
    },
  };
}
