// Voice messages in a composer: the microphone, the recording and the primary
// button, the same for a conversation and for a task's reply boxes.
//
// A recording is sent as a message of its own, with the files in the tray and
// without the words in the box: those stay a draft.

import { composerExpansionOf } from "./composerExpansion.js";
import { composerPartIds } from "./composer.js";
import { mountComposerVoice } from "./composerVoice.js";
import { primaryAction } from "./composerAction.js";
import { ICON_SEND, ICON_SQUARE } from "./icons.js";
import { notifyError } from "./notify.js";
import { deviceModelsAddress, watchSettingsRecord } from "./settingsRecords.js";
import { releaseVoiceRecorder, voiceRecorderFor } from "./voiceRecordings.js";

/** The bridge's cap on one message's or comment's attachments. */
const ATTACHMENTS_MAX = 10;

/** Where each recording was uploaded. Kept past a view, like the recording:
 *  a failed message must still be known as the one that carried it. */
const uploads = new WeakMap();

function paintButton(send, { action, label, disabled }) {
  if (send.dataset.action !== action) {
    // Only a change of icon moves; the first paint finds Send already there.
    if (send.dataset.action || action !== "send") {
      send.dataset.swapped = "";
      send.innerHTML = action === "send" ? ICON_SEND : ICON_SQUARE;
    }
    send.dataset.action = action;
  }
  send.disabled = disabled;
  if (send.title === label) return;
  send.title = label;
  send.setAttribute("aria-label", label);
}

/**
 * `key` names the conversation or task the recording belongs to, and
 * `availability(catalog)` says whether its recipient can listen. `upload`,
 * `deliver(attachments)` and `tray()` are the composer's own: its attachment
 * upload, its way of sending and its attachments. `deliver` settles once the
 * message is taken; `queued(error)` says whether one that threw is still in a
 * write queue, which may yet deliver it. `noun` is what the surface sends.
 * `recorder` is for tests.
 */
export function mountVoiceMessage(root, {
  key, deviceId, inputId, noun, availability: canListen, upload, deliver, tray, queued = () => false, onChange, recorder: given,
}) {
  const recorder = given || voiceRecorderFor(key);
  const mic = root.querySelector(`#${composerPartIds(inputId).mic}`);
  let catalog = null;
  const availability = () => canListen(catalog);
  const voice = mountComposerVoice(root, {
    ids: { input: inputId }, recorder, availability, onChange,
    expansion: composerExpansionOf(root.querySelector(`#${inputId}`)),
    upload: async (file, base64) => {
      const descriptor = await upload(file, base64);
      uploads.set(file, descriptor);
      return descriptor;
    },
    onError: (message) => { if (message) notifyError("Voice message", message); },
  });
  const models = watchSettingsRecord(deviceModelsAddress(deviceId), (value) => {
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

  /** A message took the recording, and the files that went with it. A file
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
    /** Paint the primary button. `label` and `busy` are the composer's own:
     *  what its Send is called, and whether it can send at all right now.
     *  `offered` is false where nothing can be sent. */
    paintSend(send, { label, busy, hasText, hasAttachments, agentRunning = false, offered = true }) {
      mic.hidden = !offered;
      voice.refresh();
      const phase = voice.phase();
      const { enabled, reason } = availability();
      const blocked = phase === "ready" && !enabled;
      const next = primaryAction({ voice: phase, voiceBlocked: blocked, hasText, hasAttachments, agentRunning });
      const sends = next.action === "send";
      paintButton(send, {
        action: next.action,
        label: sends ? (blocked && reason) || label : next.label,
        disabled: next.disabled || (sends && busy),
      });
    },
    /** Send the recording with the tray's files, as a message of its own. It
     *  is given up only once the message is taken or queued. */
    async send() {
      const { enabled, reason } = availability();
      if (!enabled) throw new Error(reason);
      const files = tray()?.attachments() || [];
      if (files.length >= ATTACHMENTS_MAX) throw new Error(`A ${noun} takes ${ATTACHMENTS_MAX} files. Remove one to send the recording.`);
      const attachments = [...files, await voice.attachment()];
      try {
        const result = await deliver(attachments);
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
