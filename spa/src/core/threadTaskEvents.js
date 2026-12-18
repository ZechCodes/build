import { chatTaskNoticeOf } from "./trackerNotice.js";
import { isAgentMessage } from "./unreadAnchor.js";

function eventKey(task, operation) {
  if (task.comment_id) return JSON.stringify([task.task_id, "comment", task.comment_id]);
  if (operation) return JSON.stringify([task.task_id, "operation", operation]);
  return null;
}

function mergeNotices(first, next) {
  if (!first) return next;
  if (!next) return first;
  const preferred = next.verdict ? next : first;
  return {
    ...preferred,
    actor: first.actor?.identity ? first.actor : next.actor || first.actor,
    mentions_user: first.mentions_user || next.mentions_user,
    standalone: first.standalone || next.standalone,
  };
}

function taskEventOf(item) {
  const message = item.data;
  if (item.type !== "message" || !message || message.delivery_status === "dismissed") return null;
  const notice = chatTaskNoticeOf(message);
  const task = message.task_action || notice;
  if (!task?.task_id) return null;
  return {
    notice,
    key: eventKey(task, message.operation_id),
    agentSequences: isAgentMessage(item) ? [Number(message.sequence)] : [],
  };
}

/** Keep the first position and combine details from any later delivery. The
 * thread still owns both records and their sequences for paging and receipts. */
export function threadTaskEvents(items) {
  const events = new Map();
  const byIdentity = new Map();
  const duplicateOf = new Map();
  const duplicates = new Set();
  for (const item of items) {
    const event = taskEventOf(item);
    if (!event) continue;
    const { key, notice, agentSequences } = event;
    const first = byIdentity.get(key);
    if (!first) {
      if (key) byIdentity.set(key, item);
      events.set(item, { notice, agentSequences, aliases: [] });
      continue;
    }
    const original = events.get(first);
    original.notice = mergeNotices(original.notice, notice);
    original.agentSequences.push(...agentSequences);
    duplicates.add(item);
    if (Number.isFinite(item.data.sequence)) {
      original.aliases.push(item.data.sequence);
      duplicateOf.set(item.data.sequence, first.data.sequence);
    }
  }
  return { events, duplicateOf, duplicates };
}
