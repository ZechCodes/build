// The recorders, one per conversation or task. A recording outlives the view
// that made it: leaving a task and coming back finds it still there, unsent.

import { createVoiceRecorder } from "./voiceRecorder.js";

const recorders = new Map();

export function voiceRecorderFor(key, create = createVoiceRecorder) {
  if (!recorders.has(key)) recorders.set(key, create());
  return recorders.get(key);
}

/** Forget a recorder that holds nothing. Asked for when a view leaves. */
export function releaseVoiceRecorder(key) {
  if (recorders.get(key)?.state().phase === "idle") recorders.delete(key);
}
