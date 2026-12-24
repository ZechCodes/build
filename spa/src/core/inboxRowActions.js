// What an Inbox row's menu does (#343). Each verb is sent, and the answer is
// written into the cache every surface paints from; the push that follows says
// the same. A refusal changes nothing and is said in a notice. A level
// (core/levelChanges.js) and, on an older bridge, watching a task
// (core/inboxTaskWatch.js) show at once.

import { keepsAlerts } from "./alertStore.js";
import { levelOfOptionId } from "./attentionLevel.js";
import { captureAgentRow, patchAgentIfUnwritten } from "./agentRowRecord.js";
import { ROW_RECORD_KIND } from "./cachedRows.js";
import { scopeFor } from "./cacheScope.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { deviceMethodSupport, onDeviceMethodSupportChanged, readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { CHAT_ROW } from "./inboxConversations.js";
import { verbCall } from "./inboxDevices.js";
import { inboxRowOptions, presetOf } from "./inboxRowOptions.js";
import { onLevelPicked, pickLevel, shownLevel } from "./levelChanges.js";
import { presetUntil } from "./snooze.js";
import { captureTaskAction, dispatchTaskAction } from "./taskActionDispatch.js";
import { writeTaskStatus } from "./trackerBoardModel.js";
import { readTasksRecord } from "./trackerCache.js";
import { toggleWorkspaceLock, workspaceLockState } from "./workspaceLock.js";
import { watchWorkspaceLockSupport } from "./workspaceLockSupport.js";

const SNOOZE_METHOD = "inbox.snooze";
const COMPLETE_CHAT_METHOD = "inbox.completeChat";

const SNOOZE_WORDS = Object.freeze({ doing: "snooze this", failure: "Could not snooze this",
  unsupported: "This device does not support snoozing." });
const UNSNOOZE_WORDS = Object.freeze({ doing: "unsnooze this", failure: "Could not unsnooze this",
  unsupported: SNOOZE_WORDS.unsupported });
const MOVE_WORDS = Object.freeze({ doing: "move this task", failure: "Could not move this task",
  unsupported: "This device does not support moving this task." });
const WATCH_WORDS = Object.freeze({ doing: "change who watches this chat", failure: "Could not change watching",
  unsupported: "This device does not support changing who watches this chat." });
const COMPLETE_WORDS = Object.freeze({ doing: "mark this chat done", failure: "Could not mark this chat done",
  unsupported: "This device does not support marking a chat done." });

/** One task verb: sent on the row's own device, its full answer cached. The
 *  device's call fences the write (core/deviceContexts.js). Fencing the capture
 *  too would make the cache refuse the verb's own answer as an older read. */
async function sendTaskVerb(row, words, send) {
  const task = { id: row.taskId, number: row.number };
  const owner = captureTaskAction({ deviceId: row.deviceId, projectId: row.projectId, taskId: row.taskId,
    callRpc: verbCall(row, words.doing), task });
  await send((method, params) => dispatchTaskAction(owner, method, params));
}

async function moveTask(row, status) {
  const { tasks = [], columns } = await readTasksRecord(row.deviceId, row.projectId) || {};
  const task = tasks.find(({ id }) => id === row.taskId);
  if (!task) throw new Error("This task is no longer on this device.");
  await sendTaskVerb(row, MOVE_WORDS, (call) => writeTaskStatus(call, task, status, columns));
}

const taskVerb = (words, method, paramsOf = () => ({})) => ({
  words,
  run: (row, action) => sendTaskVerb(row, words, (call) => call(method, { task_id: row.taskId, ...paramsOf(action) })),
});

const captureRow = ({ deviceId, entityId, workspaceId }, live) => captureAgentRow({
  deviceId, entityId, kind: workspaceId ? "workspace" : "project",
  address: { deviceId, entityId, kind: ROW_RECORD_KIND }, feed: { deviceId, entityId: "", kind: "feed" }, live,
});

/** One agent verb. `patch(answer)` answers the agent's changed fields; a field
 *  that comes back undefined leaves the agent. */
const agentVerb = (words, method, patch, paramsOf = () => ({})) => ({
  words,
  async run(row, action) {
    const scope = scopeFor(row.deviceId);
    const captured = await captureRow(row, () => scope.active());
    const answer = await verbCall(row, words.doing)(method, { entity_id: row.entityId, agent_id: row.agentId,
      ...(row.threadId ? { thread_id: row.threadId } : null), ...paramsOf(action) });
    if (answer?.agent_id && answer.agent_id !== row.agentId) throw new Error("This device answered for another chat.");
    const changed = patch(answer || {});
    await patchAgentIfUnwritten(captured, row.agentId, (agent) => withFields(agent, changed));
  },
});

function withFields(agent, fields) {
  const next = { ...agent, ...fields };
  for (const [name, value] of Object.entries(fields)) if (value === undefined) delete next[name];
  return next;
}

const untilOf = (action) => ({ until: presetUntil(presetOf(action)) });
const snoozeOf = ({ snooze }) => ({ snooze });
/** An answer without the time says nothing the push will not. */
const endedOf = ({ ended_at }) => (ended_at ? { ended_at } : {});

const TASK_VERBS = Object.freeze({
  done: { words: MOVE_WORDS, run: (row) => moveTask(row, "done") },
  close: { words: MOVE_WORDS, run: (row) => moveTask(row, "closed") },
  snooze: taskVerb(SNOOZE_WORDS, "tasks.snooze", untilOf),
  unsnooze: taskVerb(UNSNOOZE_WORDS, "tasks.unsnooze"),
});

const AGENT_VERBS = Object.freeze({
  done: agentVerb(COMPLETE_WORDS, "conversation.complete", endedOf),
  watch: agentVerb(WATCH_WORDS, "conversation.watch", () => ({ watched: true })),
  unwatch: agentVerb(WATCH_WORDS, "conversation.unwatch", () => ({ watched: false })),
  snooze: agentVerb(SNOOZE_WORDS, "conversation.snooze", snoozeOf, untilOf),
  unsnooze: agentVerb(UNSNOOZE_WORDS, "conversation.unsnooze", snoozeOf),
});

const isChat = (row) => row.kind === CHAT_ROW;

/**
 * `redraw` repaints the Inbox. `taskWatch.set(row, watched)` moves a task's
 * watch. `follow(deviceIds)` keeps what each device serves, from the cache.
 */
export function createInboxRowActions({ redraw, taskWatch }) {
  const lockSupport = new Map(); // deviceId -> its cached lock capability
  const followed = new Map(); // deviceId -> stop following it
  const busy = new Set(); // keys of the rows a verb is in flight for
  const stopMethods = onDeviceMethodSupportChanged(redraw);
  const stopLevels = onLevelPicked(redraw);

  const lockOf = (row) => workspaceLockState(row.workspace, lockSupport.get(row.deviceId));
  const supportFor = (row) => ({
    snooze: deviceMethodSupport(row.deviceId, SNOOZE_METHOD) === true,
    completeChat: deviceMethodSupport(row.deviceId, COMPLETE_CHAT_METHOD) === true,
    lock: isChat(row) ? lockOf(row) : null,
    level: keepsAlerts(row.deviceId) ? shownLevel(row, row) : null,
  });

  const toggleLock = (row) => {
    const lock = lockOf(row);
    return lock && toggleWorkspaceLock(lock, redraw);
  };
  const taskHandlers = { watch: (row) => taskWatch.set(row, true), unwatch: (row) => taskWatch.set(row, false) };
  const agentHandlers = { lock: toggleLock, unlock: toggleLock };

  async function runVerb({ words, run }, row, action) {
    try {
      await run(row, action);
    } catch (error) {
      notifyCommandFailure(error, words.failure, words.unsupported);
    }
  }

  function start(row, action) {
    const name = presetOf(action) ? "snooze" : action;
    const [handlers, verbs] = isChat(row) ? [agentHandlers, AGENT_VERBS] : [taskHandlers, TASK_VERBS];
    if (handlers[name]) return handlers[name](row);
    return verbs[name] && runVerb(verbs[name], row, action);
  }

  function followDevice(deviceId) {
    void readDeviceMethodSupport(deviceId);
    return watchWorkspaceLockSupport(deviceId, (supported) => {
      if (lockSupport.get(deviceId) === supported) return;
      lockSupport.set(deviceId, supported);
      redraw();
    });
  }

  function follow(deviceIds) {
    const wanted = new Set(deviceIds);
    for (const [deviceId, stop] of followed) {
      if (wanted.has(deviceId)) continue;
      stop();
      followed.delete(deviceId);
      lockSupport.delete(deviceId);
    }
    for (const deviceId of wanted) if (!followed.has(deviceId)) followed.set(deviceId, followDevice(deviceId));
  }

  return {
    follow,
    optionsFor: (row, now) => inboxRowOptions(row, supportFor(row), now),
    /** One press at a time per row; a second while it is in flight is dropped. */
    async act(row, action) {
      const level = levelOfOptionId(action);
      if (level) return pickLevel(row, level); // a later pick replaces one under way
      if (busy.has(row.key)) return;
      busy.add(row.key);
      try {
        await start(row, action);
      } finally {
        busy.delete(row.key);
      }
    },
    dispose() {
      stopMethods();
      stopLevels();
      follow([]);
    },
  };
}
