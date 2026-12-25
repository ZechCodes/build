// The icon each kind of past action leads its row with (#630): the app's
// shared glyphs, so a comment here is the comment icon it is everywhere else.

import {
  ICON_AGENT, ICON_ARCHIVE, ICON_BELL, ICON_BRAIN, ICON_CHAT, ICON_CHECK, ICON_COMMENT, ICON_FOLD_VERTICAL, ICON_GIT_COMMIT,
  ICON_GIT_MERGE, ICON_HISTORY, ICON_INFO, ICON_PAUSE, ICON_PLAY, ICON_REFRESH, ICON_REVIEW, ICON_SQUARE, ICON_STOP_SIGN, ICON_TASK,
  ICON_TRASH_2, ICON_TRIANGLE_ALERT, ICON_UPLOAD, ICON_WEBHOOK, ICON_WORKFLOW, ICON_WORKSPACE, ICON_WRENCH, ICON_X,
} from "./icons.js";

const EVENT_ICONS = Object.freeze({
  narration: ICON_CHAT, reasoning: ICON_BRAIN, tool_use: ICON_WRENCH, tool_result: ICON_WRENCH, task_update: ICON_WORKFLOW,
  compaction: ICON_FOLD_VERTICAL,
  session_started: ICON_PLAY, session_ended: ICON_SQUARE, run_started: ICON_PLAY, run_failed: ICON_TRIANGLE_ALERT,
  blocked: ICON_STOP_SIGN, review_blocked: ICON_STOP_SIGN, idle_unreported: ICON_PAUSE, done: ICON_CHECK,
  revision_created: ICON_REVIEW, approved: ICON_CHECK, stage_approved: ICON_CHECK, stage_completed: ICON_CHECK,
  stage_started: ICON_PLAY, implementation_started: ICON_PLAY, stage_invalidated: ICON_TRIANGLE_ALERT,
  worktree_reused: ICON_REFRESH, worktree_recreated: ICON_REFRESH, worktree_deleted: ICON_TRASH_2, recovery_failed: ICON_TRIANGLE_ALERT,
  implementation_archived: ICON_ARCHIVE, committed: ICON_GIT_COMMIT, pushed: ICON_UPLOAD, merged: ICON_GIT_MERGE, abandoned: ICON_X,
});

/** By `buildNoticeLine`'s kind. */
const NOTICE_ICONS = Object.freeze({
  message: ICON_AGENT, alert: ICON_BELL, blocked: ICON_STOP_SIGN, failed: ICON_TRIANGLE_ALERT, idle: ICON_PAUSE,
  restart: ICON_REFRESH, retry: ICON_REFRESH, held: ICON_TASK, task: ICON_TASK, comment: ICON_COMMENT, review: ICON_REVIEW,
  workspace: ICON_WORKSPACE, webhook: ICON_WEBHOOK,
});

/** What a task line is about, by the words in its action; a task otherwise. */
const TASK_ICONS = [
  [/comment/, ICON_COMMENT],
  [/failed/, ICON_TRIANGLE_ALERT],
  [/review|approved|rejected|changes requested/, ICON_REVIEW],
  [/^blocked/, ICON_STOP_SIGN],
];

export const eventIcon = (kind) => EVENT_ICONS[kind] || ICON_HISTORY;
export const noticeIcon = (kind) => NOTICE_ICONS[kind] || ICON_INFO;
export const taskIcon = (action) => TASK_ICONS.find(([words]) => words.test(String(action || "")))?.[1] || ICON_TASK;
