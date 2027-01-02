// The Inbox's Mark all read (#1666): one pass over the rows the filters show.
//
// The click freezes each row's proven read bound before anything is awaited
// (core/inboxReadBounds.js), so a message that arrives while the reports are
// in flight is never covered by them. A row the cache has not proven is left
// unread, and the outcome says so; its machine is then asked, so the next
// click can mark it. That ask never opens the conversation.

import { warmInboxThread } from "./cacheSync.js";
import { verbCall, deviceCall } from "./inboxDevices.js";
import { createInboxReadBounds, isBulkReadTarget } from "./inboxReadBounds.js";
import { markSeen } from "./inboxSeen.js";
import { createInboxTaskDetailDemand } from "./inboxTaskDetailDemand.js";
import { readCached, subscribeCache } from "./localCache.js";
import { captureTaskContentRead } from "./taskContentAuthority.js";
import { wrapTaskMutationCall } from "./taskMutationFence.js";
import { THREAD_RECORD_KIND } from "./thread.js";
import { syncThreadWindow } from "./threadSync.js";
import { advanceTaskReadThrough, readTaskRecord, taskAddress } from "./trackerCache.js";

const threadAddress = (row) => ({ deviceId: row.deviceId, entityId: row.entityId, kind: THREAD_RECORD_KIND,
  sub: row.conversationId || row.agentId });

/** The cache the rest of the app already keeps, and the reads that warm it.
 *  A task's detail is read on demand unless the caller brings its own read. */
export const cachedReadSources = ({ refreshTask = createInboxTaskDetailDemand().refresh } = {}) => ({
  warmChat: warmInboxThread,
  watchChat: (row, read) => subscribeCache(threadAddress(row), read),
  loadChat: async (row) => (await readCached(threadAddress(row)))?.value,
  loadTask: (row) => readTaskRecord(row.deviceId, row.projectId, row.taskId),
  refreshChat: (row) => syncThreadWindow({ deviceId: row.deviceId, call: verbCall(row), entityId: row.entityId,
    agentId: row.agentId, conversationId: row.conversationId, threadId: row.threadId, unreadAfter: row.unreadAfter, priority: "background" }),
  refreshTask,
});

async function reportTaskRead({ deviceId, projectId, taskId, through }) {
  const send = async () => {
    const contentRead = await captureTaskContentRead(taskAddress(deviceId, projectId, taskId), { revalidate: "full" });
    await deviceCall(deviceId)("tasks.read_through", { task_id: taskId, event_id: through });
    await advanceTaskReadThrough(deviceId, projectId, taskId, through, { issuedRead: contentRead.readOrder });
  };
  await wrapTaskMutationCall(deviceId, "tasks.read_through", send, { projectId, taskId });
  return true;
}

/** How each kind of row tells its machine how far it has been read. */
const READ_REPORTS = {
  chat: (bound) => markSeen(bound.entityId, bound.agentId, null, bound.through, bound.threadId, bound.deviceId),
  task: reportTaskRead,
};

const conversations = (count) => `${count} ${count === 1 ? "conversation" : "conversations"}`;

/** The pass in the reader's words; `retry` when something stayed unread. */
export function bulkReadMessage({ marked, failed, unproven }) {
  const kept = failed + unproven;
  if (!kept) return { text: marked ? `Marked ${conversations(marked)} read` : "Nothing to mark read", retry: false };
  const lead = marked ? `Marked ${marked} read. ` : "";
  return { text: `${lead}${conversations(kept)} could not be confirmed and ${kept === 1 ? "stays" : "stay"} unread. Try again.`,
    retry: true };
}

/**
 * `prepare(rows)` on every paint keeps bounds ready for the rows on screen;
 * `run(rows)` marks exactly those rows and resolves with what happened, or
 * null when a pass is already running.
 */
export function createInboxMarkAllRead({ io = cachedReadSources(), senders = READ_REPORTS } = {}) {
  const bounds = createInboxReadBounds(io);
  let running = false, disposed = false;

  const report = ({ bound }) => Promise.resolve().then(() => senders[bound.kind](bound)).then(Boolean, () => false);

  async function run(rows) {
    if (running) return null;
    const { ready, unproven } = bounds.freeze(rows.filter(isBulkReadTarget));
    running = true;
    try {
      const accepted = (await Promise.all(ready.map(report))).filter(Boolean).length;
      if (!disposed) await bounds.refresh(unproven);
      return { marked: accepted, failed: ready.length - accepted, unproven: unproven.length };
    } finally {
      running = false;
    }
  }

  return { prepare: bounds.prepare, run, isRunning: () => running, dispose() { disposed = true; bounds.prepare([]); } };
}
