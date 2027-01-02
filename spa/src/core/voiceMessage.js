// Voice messages in a composer: the microphone, the recording and the primary
// button, the same for a conversation and for a task's reply boxes.
//
// A recording is sent as a message of its own, with the files in the tray and
// without the words in the box: those stay a draft. Where recordings are turned
// into text (core/chosenTranscription.js), the text joins that draft instead,
// and the recording is given up. A form with nobody to send a
// recording to (core/taskComposer.js) has only that second way.

import { watchChosenTranscription } from "./chosenTranscription.js";
import { composerExpansionOf } from "./composerExpansion.js";
import { paintPrimaryButton } from "./composer.js";
import { mountComposerVoice } from "./composerVoice.js";
import { primaryAction } from "./composerAction.js";
import { spaceErrorNotice } from "./spaceNotices.js";
import { addToDraft, recordingTextFor } from "./recordingText.js";
import { deviceModelsAddress, watchSettingsRecord } from "./settingsRecords.js";
import { releaseVoiceRecorder, voiceRecorderFor } from "./voiceRecordings.js";
import { TRANSCRIBED_MAX_MS } from "./wavRecording.js";

/** The bridge's cap on one message's or comment's attachments. */
const ATTACHMENTS_MAX = 10;

const MESSAGE_WORDS = Object.freeze({
  dictate: "Dictate a message", ready: "Recording stopped. Play, discard or send it.", added: "The text was added to your message.",
});
const NOBODY_LISTENS = Object.freeze({ enabled: false, reason: "Recordings aren’t being turned into text." });
const RECORDS = Object.freeze({ enabled: true, reason: "" });

/** A field with no expansion of its own always stands open. */
const standing = (field) => ({
  expand() {},
  hold: () => () => {},
  focus() {
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  },
});

/** Where each recording was uploaded. Kept past a view, like the recording:
 *  a failed message must still be known as the one that carried it. */
const uploads = new WeakMap();

/**
 * `key` names the conversation or task the recording belongs to, and
 * `availability(catalog)` says whether its recipient can listen. `upload`,
 * `deliver(attachments)` and `tray()` are the composer's own: its attachment
 * upload, its way of sending and its attachments. `deliver` settles once the
 * message is taken; `queued(error)` says whether one that threw is still in a
 * write queue, which may yet deliver it. `noun` is what the surface sends.
 * Without `deliver` nobody can be sent a recording: each one becomes text, and
 * one that fails is kept until it is tried again or discarded. `words` is what
 * the surface calls dictating, a stopped recording and text that arrived.
 * `recorder` is for tests.
 */
export function mountVoiceMessage(root, {
  key, deviceId, inputId, noun, availability: canListen = () => NOBODY_LISTENS, upload, deliver = null, tray, queued = () => false, onChange,
  words = MESSAGE_WORDS, recorder: given, suspended = () => false,
}) {
  const notifyError = spaceErrorNotice();
  const recorder = given || voiceRecorderFor(key);
  const field = root.querySelector(`#${inputId}`);
  const text = recordingTextFor(recorder);
  let catalog = null;
  let canSend = true;
  let sending = false;
  let left = false;
  let composing = false;
  const dictates = { enabled: true, reason: "", title: words.dictate };
  /** Whether the recipient takes recordings, or null while that waits for the
   *  machine to list its models. */
  const hears = () => {
    const { enabled, unknown } = canListen(catalog);
    return unknown ? null : enabled;
  };
  const becomesText = () => transcription.becomesText(hears());
  /** Sound or text, a recording made now can be used whatever the models
   *  turn out to take. */
  const eitherWay = () => hears() === null && transcription.becomesText(false);
  const availability = () => {
    if (becomesText()) return dictates;
    return eitherWay() ? RECORDS : canListen(catalog);
  };
  const transcribe = () => text.start(transcription.call);

  const TEXT_STEPS = {
    none: () => { if (recorder.state().phase === "ready" && !sending && becomesText()) void transcribe(); },
    /** A failed one is an ordinary recording again once it need not be text. */
    failed: () => { if (deliver && !becomesText()) text.reset(); },
    /** Kept as sound, until its recipient turns out to take text alone. */
    sound: () => { if (hears() === false && becomesText()) text.reset(); },
    done() {
      if (composing || field.readOnly || field.disabled) return;
      const { live } = text.state();
      addToDraft(field, text.take(), live);
      recorder.discard();
      voice.say(words.added);
    },
  };
  /** Move the recording's text along, if there is anything to do and it is
   *  known what is wanted. */
  const advance = () => {
    if (!left && !suspended() && transcription.decided()) TEXT_STEPS[text.state().phase]?.();
  };
  const advanceSoon = () => queueMicrotask(advance);
  const composingNow = () => { composing = true; };
  const composed = () => { composing = false; advanceSoon(); };
  field.addEventListener("compositionstart", composingNow);
  field.addEventListener("compositionend", composed);
  const changed = () => {
    onChange();
    advanceSoon();
  };
  const recipientChanged = () => {
    voice.refresh();
    changed();
  };
  const transcription = watchChosenTranscription(deviceId, recipientChanged);
  const leaveText = text.subscribe(({ phase, code }) => {
    if (phase === "failed" && code === "turned_off") void transcription.refresh();
    advanceSoon();
  });
  const voice = mountComposerVoice(root, {
    ids: { input: inputId }, recorder, availability, offered: () => canSend, suspended,
    readyWords: words.ready, onChange: changed, text, retry: () => void transcribe(),
    sound: { offered: () => Boolean(deliver) && hears() === true, use: text.keep },
    startOptions() {
      const dictate = becomesText();
      if (dictate) text.listen(transcription);
      return dictate || eitherWay() ? { maxMs: TRANSCRIBED_MAX_MS } : undefined;
    },
    expansion: composerExpansionOf(field) || standing(field),
    upload: async (file, base64) => {
      const descriptor = await upload(file, base64);
      uploads.set(file, descriptor);
      return descriptor;
    },
    onError: (message) => { if (message) notifyError(message); },
  });
  const models = watchSettingsRecord(deviceModelsAddress(deviceId), (value) => {
    catalog = value || null;
    recipientChanged();
  });

  /** Whether a recording can be started at all here, right now. */
  const offer = (offered) => {
    canSend = offered;
    voice.refresh();
    advanceSoon();
  };

  /** Whether these attachments include the recording still held here. */
  const holds = (attachments = []) => {
    const file = recorder.state().recording?.file;
    const path = file && uploads.get(file)?.path;
    return Boolean(path) && attachments.some((one) => one.path === path);
  };

  /** A message took the recording, and the files that went with it. A file
   *  added since then is not one of them. */
  const settle = (attachments, clearTray = true) => {
    if (!holds(attachments)) return;
    const files = clearTray ? tray() : null;
    const taken = new Set(attachments.map(({ path }) => path));
    if (files && !files.busy() && files.attachments().every(({ path }) => taken.has(path))) files.clear();
    voice.discard();
  };

  const filesForSend = context => context?.files?.map(file => file.descriptor) ?? tray()?.attachments() ?? [];
  const deliverRecording = (attachments, context) => context === undefined ? deliver(attachments) : deliver(attachments, {
    ...context,
    onAdmitted() { settle(attachments, false); context.unlock(); },
  });

  async function sendWith(files, { context, clearTray }) {
    const attachments = [...files, await voice.attachment()];
    try {
      const result = await deliverRecording(attachments, context);
      settle(attachments, clearTray);
      return result;
    } catch (error) {
      if (queued(error)) settle(attachments, clearTray);
      throw error;
    }
  }

  return {
    phase: voice.phase,
    active: () => voice.phase() !== "idle",
    ready: () => voice.phase() === "ready",
    offer,
    discard: voice.discard,
    holds,
    landed: settle,
    /** Paint the primary button. `label` and `busy` are the composer's own:
     *  what its Send is called, and whether it can send at all right now.
     *  `offered` is false where nothing can be sent. */
    paintSend(send, { label, busy, hasText, hasAttachments, agentRunning = false, offered = true }) {
      offer(offered);
      const phase = voice.phase();
      const { enabled, reason } = canListen(catalog);
      const blocked = phase === "ready" && !enabled;
      const next = primaryAction({ voice: phase, voiceBlocked: blocked, hasText, hasAttachments, agentRunning });
      const sends = next.action === "send";
      paintPrimaryButton(send, {
        action: next.action,
        label: sends ? (blocked && reason) || label : next.label,
        disabled: next.disabled || (sends && busy),
      });
    },
    /** Send the recording with the tray's files, as a message of its own. It
     *  is given up only once the message is taken or queued. */
    async send({ context, clearTray = true } = {}) {
      const { enabled, reason } = canListen(catalog);
      if (!enabled) throw new Error(reason);
      const files = filesForSend(context);
      if (files.length >= ATTACHMENTS_MAX) throw new Error(`A ${noun} takes ${ATTACHMENTS_MAX} files. Remove one to send the recording.`);
      sending = true;
      try {
        return await sendWith(files, { context, clearTray });
      } finally {
        sending = false;
      }
    },
    dispose() {
      left = true;
      field.removeEventListener("compositionstart", composingNow);
      field.removeEventListener("compositionend", composed);
      leaveText();
      transcription.dispose();
      models.dispose();
      voice.dispose();
      releaseVoiceRecorder(key);
    },
  };
}
