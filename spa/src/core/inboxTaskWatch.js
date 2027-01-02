// The Watch switch of a watched task's Inbox row (#125).
//
// The cached list says the change at once, which moves the row and says the
// same on the Tasks tab; the push that follows confirms it, and a refusal puts
// the watch back. Until the list agrees with an unwatch the row is held away.

import { noticeInThisSpace } from "./spaceNotices.js";
import { contextFor, deviceContextIdentity } from "./deviceContexts.js";
import { deviceSession } from "./deviceReconnect.js";
import { verbCall } from "./inboxDevices.js";
import { notifyError } from "./notify.js";
import { snoozeActive } from "./snooze.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";
import { beginTaskWatchMutation, fullTaskWatchAnswer, settleTaskWatchMutation } from "./taskWatchAuthority.js";
import { messageOf } from "./text.js";

const CHANGES = Object.freeze({
  true: { method: "tasks.watch", doing: "watch this task", failure: (name) => `Couldn't watch ${name}`, answer: "watch" },
  false: { method: "tasks.unwatch", doing: "stop watching this task", failure: (name) => `Couldn't stop watching ${name}`, answer: "unwatch" },
});

/** Whether the session a press began on is still the device's. */
function pressAuthority(deviceId) {
  const context = contextFor(deviceId), identity = deviceContextIdentity(deviceId), session = deviceSession(deviceId);
  return () => contextFor(deviceId) === context && deviceContextIdentity(deviceId) === identity
    && deviceSession(deviceId) === session && (!context || context.active());
}

function validateAnswer(entry, answer, watched) {
  if (!answer || !Object.hasOwn(answer, "task")) return;
  if (!fullTaskWatchAnswer(answer, { taskId: entry.taskId, projectId: entry.projectId, watched })) {
    throw new Error(`Expected a matching full task ${CHANGES[watched].answer} response`);
  }
}

/** Catalogue optimism, its row note and shared watch owner commit together. */
async function markCachedWatch(entry, watched, accept) {
  const owner = await beginTaskWatchMutation({ deviceId: entry.deviceId, projectId: entry.projectId }, entry.taskId, { watched, accept });
  if (!owner) throw new Error("Could not save this task's watch change.");
  return owner;
}

/** `optimisticVerb` runs one press (core/inboxView.js); `redraw` repaints. */
export function createInboxTaskWatch({ optimisticVerb, redraw }) {
  // Tasks the user stopped watching, by row key: its exact owner and a null
  // stamp while in flight, then the time the bridge stamped it. A list the
  // sync layer asked for before the unwatch landed still says watched and
  // writes that over the optimistic move, so the row stays away until the
  // cached list has moved past the unwatch — a watch made after it brings it
  // back.
  const unwatched = new Map();
  const release = (entry, owner) => {
    if (unwatched.get(entry.key)?.owner === owner) unwatched.delete(entry.key);
  };

  /** A pinned or snoozed row stays listed whoever watches it. */
  function heldAway(entry) {
    if (!unwatched.has(entry.key) || entry.inbox_pinned_at || snoozeActive(entry)) return false;
    const { stampMs } = unwatched.get(entry.key);
    if (stampMs == null || entry.updatedMs == null || entry.updatedMs <= stampMs) return true;
    unwatched.delete(entry.key);
    return false;
  }

  function hold(entry, watched, owner) {
    if (watched) unwatched.delete(entry.key);
    else unwatched.set(entry.key, { owner, stampMs: null });
  }

  /** Move the hold from the press to the time its answer names. */
  function settleHold(entry, owner, accepted, answer) {
    if (unwatched.get(entry.key)?.owner !== owner) return;
    if (accepted) unwatched.set(entry.key, { owner, stampMs: Date.parse(answer?.task?.updated_at || "") || entry.updatedMs });
    else unwatched.delete(entry.key);
  }

  async function set(entry, watched) {
    const accept = pressAuthority(entry.deviceId);
    const { method, doing, failure } = CHANGES[watched];
    const failureSummary = failure(entry.name);
    const report = noticeInThisSpace(notifyError);
    let owner;
    const write = async () => {
      owner = await markCachedWatch(entry, watched, accept);
      hold(entry, watched, owner);
      return async () => {
        await settleTaskWatchMutation(owner, { rollback: true, accept });
        release(entry, owner);
      };
    };
    const call = async () => {
      const contentRead = await captureTaskContentRead({ deviceId: entry.deviceId, projectId: entry.projectId });
      if (!accept()) throw new Error("This task's session changed before sending the action.");
      const answer = await verbCall(entry, doing)(method, { task_id: entry.taskId });
      validateAnswer(entry, answer, watched);
      settleHold(entry, owner, await settleTaskWatchMutation(owner, { answer, contentRead, accept }), answer);
    };
    try {
      await optimisticVerb(entry, { write, call, failureSummary });
    } catch (error) {
      release(entry, owner);
      redraw();
      report(failureSummary, messageOf(error));
    }
  }

  return { heldAway, set };
}
