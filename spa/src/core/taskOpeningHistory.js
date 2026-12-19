import { App } from "../appState.js";
import { deviceSession } from "./deviceReconnect.js";
import { taskUnreadKey } from "./trackerUnread.js";
import { timelineAskResolution } from "./taskTimelineWindow.js";

const RETRY_DELAY_MS = 300;
const MAX_CONSECUTIVE_FAILURES = 2;
const MAX_RETAINED_TASKS = 64;
const budgets = new Map();

function pruneBudgets() {
  for (const [key, budget] of budgets) {
    if (budgets.size <= MAX_RETAINED_TASKS) break;
    if (!budget.listeners.size) budgets.delete(key);
  }
}

function taskBudget(key, session) {
  const held = budgets.get(key);
  const budget = held && held.session === session ? held : {
    session, gaps: new Map(), pending: null, listeners: new Set(),
  };
  budgets.delete(key);
  budgets.set(key, budget);
  return budget;
}

function taskGap(budget, key) {
  if (!budget.gaps.has(key)) budget.gaps.set(key, { attempts: new Map(), failures: 0, retryAt: 0 });
  return budget.gaps.get(key);
}

function retryDelay(gap, previous) {
  if (gap.failures >= MAX_CONSECUTIVE_FAILURES) return null;
  if (previous && (previous.count !== 1 || !previous.failed)) return null;
  return Math.max(0, gap.retryAt - Date.now());
}

function settle(budget, attempt, written) {
  if (budget.pending !== attempt) return;
  budget.pending = null;
  const { gap } = attempt;
  attempt.failed = !written;
  gap.failures = written ? 0 : gap.failures + 1;
  gap.retryAt = written ? 0 : Date.now() + RETRY_DELAY_MS;
  for (const listener of [...budget.listeners]) listener();
}

// Share the automatic budget when the reader switches between the task's
// two surfaces. The active mount still owns each read and its cache fence.
export function createTaskOpeningHistory({ deviceId, projectId, taskId }, { selection, read, eligible }) {
  let owner, key;
  let activeAttempt;
  let timer;
  let disposed = false;

  function detach() {
    clearTimeout(timer);
    if (!owner) return;
    owner.listeners.delete(advance);
    settle(owner, activeAttempt, false);
    owner = null;
    pruneBudgets();
  }

  function bind() {
    const nextKey = JSON.stringify([App.accountEpoch, deviceId, projectId, taskId]);
    const session = deviceSession(deviceId);
    if (owner && key === nextKey && owner.session === session) return;
    detach();
    key = nextKey;
    owner = taskBudget(key, session);
    owner.listeners.add(advance);
    pruneBudgets();
  }

  function load(cursor, gap, previous) {
    const budget = owner;
    const attempt = { count: (previous?.count || 0) + 1, failed: false, gap };
    gap.attempts.set(cursor, attempt);
    budget.pending = activeAttempt = attempt;
    void read(cursor).then(
      (written) => settle(budget, attempt, written),
      () => settle(budget, attempt, false),
    );
  }

  function advance() {
    if (disposed || !eligible()) return;
    const next = selection();
    if (!next) return;
    bind();
    if (owner.pending) return;
    const gap = taskGap(owner, next.key);
    const previous = gap.attempts.get(next.cursor);
    const delay = retryDelay(gap, previous);
    if (delay === null) return;
    clearTimeout(timer);
    if (delay > 0) timer = setTimeout(advance, delay);
    else load(next.cursor, gap, previous);
  }

  return {
    advance,
    dispose() { disposed = true; detach(); },
  };
}

export function taskHistorySelection(record) {
  const cursor = record?.next_cursor;
  if (!cursor) return null;
  // The bridge can refresh an opaque cursor for the same retained boundary.
  const key = JSON.stringify({
    incarnation: record.timeline_incarnation, askResolution: timelineAskResolution(record),
    firstRetained: record.timeline?.[0]?.id, readThrough: taskUnreadKey(record.task?.read_through),
  });
  return { cursor, key };
}
