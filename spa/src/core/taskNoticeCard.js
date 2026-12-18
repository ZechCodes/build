// These labels are for the cached chat display. The bridge's message body
// stays intact for the agent and for conversation history.
import { esc } from "./text.js";
import { actionPhrase } from "./trackerLineWords.js";
import { FALLBACK_COLUMNS } from "./trackerModel.js";
import { isTaskNotice, noticeHref, taskNoticeOf } from "./trackerNotice.js";

const TASK_UPDATE = "Task update";
const TRACKING_LABELS = new Map([
  ["assigned", "Assigned"],
  ["unassigned", "Unassigned"],
  ["blocked", "Blocked"],
  ["unblocked", "Unblocked"],
  ["created", "Created"],
  ["edited", "Edited"],
  ["closed", "Closed"],
  ["reopened", "Reopened"],
  ["linked", "Linked"],
  ["placed", "Placed"],
  ["completed the review", "Review completed"],
]);
const DEPENDENCY_LABELS = [
  [" is unblocked.", "Unblocked"],
  [" has no unresolved prerequisites.", "Unblocked"],
  [", which you hold and stopped on its prerequisites, has none unresolved now.", "Unblocked"],
  [" is blocked again by prerequisites ", "Blocked"],
  [" could not be delivered:", "Delivery failed"],
];
const VERDICT_LABELS = new Map([
  ["approve", "Approved"],
  ["request_changes", "Changes requested"],
  ["reject", "Rejected"],
]);

function dependencyLabel(line, task) {
  // A release can be reworded with a newer title after its envelope was
  // saved. Read only the clause after the task ID, which stays stable.
  const marker = ` (${task.task_id})`;
  const end = line.indexOf(marker);
  if (end < 0 || !line.startsWith(`Task #${task.number} `)) return TASK_UPDATE;
  const clause = line.slice(end + marker.length);
  return DEPENDENCY_LABELS.find(([prefix]) => clause.startsWith(prefix))?.[1] ?? TASK_UPDATE;
}

function trackingCard(message, line) {
  const task = taskNoticeOf(message);
  const action = actionPhrase(task.action);
  if (task.comment_id || action === "commented on") {
    // Older comment notices without an anchor retain their attribution,
    // which helps the reader find the comment after opening the task.
    return task.comment_id ? { ...task, label: "Comment" } : null;
  }
  if (/^moved\b/.test(action)) {
    const column = FALLBACK_COLUMNS.find(({ id, name }) => task.to === id || action === `moved to ${name}`);
    return { ...task, label: column ? `Moved to ${column.name}` : "Moved" };
  }
  const label = TRACKING_LABELS.get(action) || otherTrackingLabel(line, task.number);
  return { ...task, label };
}

function otherTrackingLabel(line, number) {
  if (line.startsWith(`All required sub-tasks of #${number} are done`)) return "Subtasks complete";
  if (/^Agent @agent:\S+ failed while handling #\d+:/.test(line)) return "Agent failed";
  return TASK_UPDATE;
}

function assignmentLabel(operation, task, line, context) {
  const assignment = ` assigned you Build task #${task.number} — ${task.title}`;
  if (!task.number || line.length <= assignment.length || !line.endsWith(assignment)) return null;
  if (operation === `review-open-${task.task_id}`) return "Review requested";
  if (operation.startsWith("review-revision-")) return "Review updated";
  // The only automatic suffixes outside reviews describe prerequisite changes.
  // An assignment can also contain a note written by its sender.
  const details = context.replace(/^Prerequisite edges were removed: [^\n]+\. Removing an edge does not mark its task Done\.(?:\n\n|$)/, "");
  if (!details || /^Prerequisites closed without Done:\n(?:- #\d+ — [^\n]+\n)+\nRead each listed task with get_task[^\n]+decision needed\.$/.test(details)) {
    return "Assigned";
  }
  return null;
}

function deliveredCard(message, task, line, context) {
  const operation = String(message.operation_id || "");
  if (!message.from_agent && operation.startsWith("task-dependency-notice-")) {
    return { ...task, label: dependencyLabel(line, task) };
  }
  const verdict = /^review-verdict:(tc-[a-z0-9]+):\d+$/i.exec(operation);
  if (!message.from_agent && verdict) {
    const status = /^Review #\d+, revision \d+: (\w+)\./.exec(line)?.[1];
    return { ...task, label: VERDICT_LABELS.get(status) || "Review verdict", comment_id: verdict[1] };
  }
  const label = assignmentLabel(operation, task, line, context);
  return label ? { ...task, label } : null;
}

export function taskNoticeCardOf(message) {
  const task = message?.from_task;
  if (!task?.task_id || message.role !== "user" || message.from_webhook) return null;
  const body = String(message.body || "");
  const line = body.split("\n", 1)[0];
  if (isTaskNotice(message)) return trackingCard(message, line);
  return deliveredCard(message, task, line, body.slice(line.length).trim());
}

const taskNumber = (card) => card.number == null ? "" : `#${card.number}`;

export function taskNoticeCardText(card) {
  return [card.label, taskNumber(card), card.title].filter(Boolean).join(" ");
}

export function taskNoticeCardHtml(card, place) {
  const href = noticeHref(card, place);
  const attrs = `class="thread-task thread-task-notice-card" data-task-notice="${esc(card.task_id)}"`;
  const contents = `<span class="thread-task-notice-label">${esc(card.label)}</span>
    <span class="thread-task-notice-target"><span class="thread-task-number">${esc(taskNumber(card))}</span> ${esc(card.title || "")}</span>`;
  return href ? `<a ${attrs} href="${esc(href)}">${contents}</a>` : `<div ${attrs}>${contents}</div>`;
}
