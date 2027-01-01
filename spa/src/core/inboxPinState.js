// Pending choices overlay cached records. Keep this independent of the app
// shell so the Inbox projections and conversation controls share one answer.
const pending = new Map();
// Detail, roster and list subscribers repaint independently after a write.
// Hand the answer to the exact snapshots on screen at the press. A fresh
// cache record (including another client's push) always speaks for itself.
const answered = new WeakMap();
const listeners = new Set();
const keyOf = ({ deviceId, agentId, taskId }) =>
  JSON.stringify(taskId ? [deviceId, "task", taskId] : [deviceId, "agent", agentId]);

export function shownInboxPinAt(place, record) {
  const key = keyOf(place);
  const choice = pending.get(key);
  if (choice) {
    if (record) choice.painted?.add(record);
    return choice.at;
  }
  const answer = answered.get(record);
  return answer?.key === key ? answer.at : record?.inbox_pinned_at;
}

export const shownInboxPin = (place, record) => Boolean(shownInboxPinAt(place, record));

export function onPinPreview(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function announce(place) {
  for (const listener of [...listeners]) listener(place);
}

/** Show a reversal immediately, but send in press order so the first
 * answer cannot overwrite the second, even across different controls. */
export async function previewPin(place, pinned, send) {
  const key = keyOf(place);
  const prior = pending.get(key);
  // Match the bridge's fixed-width UTC timestamps while waiting for its clock.
  const at = pinned ? new Date().toISOString().replace("Z", "000000Z") : undefined;
  const painted = new Set();
  const choice = { at, painted, settled: (prior?.settled ?? Promise.resolve()).then(send) };
  pending.set(key, choice);
  announce(place);
  choice.painted = null;
  try {
    const record = await choice.settled;
    if (record) {
      const answer = { key, at: record.inbox_pinned_at };
      for (const snapshot of painted) answered.set(snapshot, answer);
    }
  } finally {
    if (pending.get(key) === choice) {
      pending.delete(key);
      announce(place);
    }
  }
}
