import { App } from "../appState.js";
import { deviceSession } from "./deviceReconnect.js";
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
    session, attempts: new Map(), failures: 0, pending: null, listeners: new Set(),
  };
  budgets.delete(key);
  budgets.set(key, budget);
  return budget;
}

function retryDelay(attempt) {
  if (!attempt) return 0;
  if (attempt.count !== 1 || !attempt.retryAt) return null;
  return Math.max(0, attempt.retryAt - Date.now());
}

function settle(budget, attempt, written) {
  if (budget.pending !== attempt) return;
  budget.pending = null;
  budget.failures = written ? 0 : budget.failures + 1;
  if (!written) attempt.retryAt = Date.now() + RETRY_DELAY_MS;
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

  function load(next, previous) {
    const budget = owner;
    const attempt = { count: (previous?.count || 0) + 1, retryAt: 0 };
    budget.attempts.set(next.key, attempt);
    budget.pending = activeAttempt = attempt;
    void read(next.cursor).then(
      (written) => settle(budget, attempt, written),
      () => settle(budget, attempt, false),
    );
  }

  function advance() {
    if (disposed || !eligible()) return;
    const next = selection();
    if (!next) return;
    bind();
    if (owner.pending || owner.failures >= MAX_CONSECUTIVE_FAILURES) return;
    const previous = owner.attempts.get(next.key);
    const delay = retryDelay(previous);
    if (delay === null) return;
    clearTimeout(timer);
    if (delay > 0) timer = setTimeout(advance, delay);
    else load(next, previous);
  }

  return {
    advance,
    dispose() { disposed = true; detach(); },
  };
}

export function taskHistorySelection(record) {
  const cursor = record?.next_cursor;
  return cursor ? { cursor, key: JSON.stringify([record.timeline_incarnation, timelineAskResolution(record), cursor]) } : null;
}
