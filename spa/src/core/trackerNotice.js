// A tracking notice, as one line in the conversation it lands in.
//
// The maintainer, with a screenshot of a project-agent conversation: "Tracking
// notices come in looking like user messages (same color and on the right).
// They should be a single line 'X did Y on Z' deep linking."
//
// They looked like that because that is what they are on the wire: a message
// on the user's side, marked `from_build`, carrying a `from_task` envelope
// and a body that reads as prose. Drawn as an ordinary bubble it reads as
// though the user wrote it — right-aligned, their colour, the whole comment
// body under it — which is three wrong claims in one row.
//
// So a message carrying both marks is a NOTICE: one quiet left-aligned line,
// the whole of it an anchor to the task, and the comment body not shown at
// all. A press is what opens it; the line is the news that there is something
// to open.
//
// # Two sources, one shape
//
// `task_notice` is the structured field (#35), and is read when it is there.
// Everything sent before it exists carries the same facts only as prose, so
// the body's first line is parsed as a fallback.
//
// The parse is allowed to fail. `from_task` already carries the id, the
// number and the title, so the LINK never depends on it — only the actor and
// the verb do, and a line that cannot name them says the task alone rather
// than nothing. A notice that degrades to "#32 Title" is still a notice, still
// on the left, still one line, and still opens the right page.
//
// Pure: no DOM, no app imports.

import { esc } from "./text.js";
import { hashFromRoute } from "./router.js";
import { actionPhrase } from "./trackerLineWords.js";
import { noticeLineText, noticeWords } from "./trackerNoticeWords.js";
import { actorHref } from "./trackerIdentity.js";

export const NOTICE_CLASS = "thread-task-notice";

/** Whether this message is a tracking notice rather than something a person
 *  or an agent said. Both marks, because `from_build` alone is the restart
 *  notice — which is an instruction to the agent and reads as one. */
export const isTaskNotice = (message) => Boolean(message?.from_build && message?.from_task);

/**
 * The body's first line, as the facts it states.
 *
 * The shape the bridge writes is `#32 Some title — agent-01M… commented: …`.
 * Prefer the saved task title when splitting the header, since both the title
 * and comment can contain em dashes.
 */
function noticeFromBody(body, envelope) {
  const line = String(body || "").split("\n")[0].trim();
  const prefix = `#${envelope.number} ${envelope.title} — `;
  const at = line.startsWith(prefix) ? prefix.length - 3 : line.split(": ", 1)[0].lastIndexOf(" — ");
  if (!line.startsWith("#") || at === -1) return null;
  const tail = line.slice(at + 3).trim();
  // `<actor> <verb>` up to the colon that introduces what was said.
  const said = tail.split(":")[0].trim();
  const gap = said.indexOf(" ");
  if (gap === -1) return null;
  return { actor: said.slice(0, gap), action: said.slice(gap + 1).trim() };
}

/**
 * One notice's facts, from the structured field where there is one and from
 * the body's prose where there is not.
 *
 * The task itself always comes from the envelope: it is the one part that was
 * never prose, and the link is built from it whether the rest parses or not.
 */
/** Which task, from the envelope first: it is the one part that was never
 *  prose, so it is the one part that cannot be lost to a parse. */
const taskPartOf = (envelope, stated) => ({
  task_id: envelope.task_id || stated?.task_id || "",
  number: envelope.number ?? stated?.number ?? null,
  title: envelope.title || stated?.title || "",
});

/** Who did what, from the field where there is one and from the prose where
 *  there is not. The prose carries no comment id — there is nowhere in a
 *  sentence for one — so a fallback notice lands on the task rather than on
 *  the comment, which is the right page either way. */
function actPartOf(stated, body, envelope) {
  if (stated) {
    return statedActPart(stated);
  }
  const parsed = noticeFromBody(body, envelope) || {};
  return { actor: parsed.actor || "", action: parsed.action || "", assignee: null, assignee_identity: null, comment_id: null, to: null };
}

const statedActPart = (stated) => ({
  actor: stated.actor || "",
  action: stated.action || "",
  assignee: stated.assignee || null,
  assignee_identity: stated.assignee_identity || null,
  comment_id: stated.comment_id || null,
  to: stated.to || null,
  mentions_user: stated.mentions_user === true,
});

export function taskNoticeOf(message) {
  if (!isTaskNotice(message)) return null;
  const stated = message.task_notice || null;
  const envelope = message.from_task || {};
  return { ...taskPartOf(envelope, stated), ...actPartOf(stated, message.body, envelope) };
}

const TASK_UPDATE = "task update";
const DEPENDENCY_LABELS = [
  [" is unblocked.", "unblocked"],
  [" has no unresolved prerequisites.", "unblocked"],
  [", which you hold and stopped on its prerequisites, has none unresolved now.", "unblocked"],
  [" is blocked again by prerequisites ", "blocked"],
  [" could not be delivered:", "delivery failed"],
];
const VERDICT_LABELS = new Map([
  ["approve", "approved"],
  ["request_changes", "changes requested"],
  ["reject", "rejected"],
]);

/** The notices that report a failure, by the action their line says. */
const FAILURE_ACTIONS = new Set(["delivery failed", "agent failed"]);

/** What a folded group's line counts this notice as: "failed", or nothing. */
export const noticeTrouble = (notice) => (FAILURE_ACTIONS.has(notice?.action) ? "failed" : undefined);

function dependencyLabel(line, task) {
  // A release can be reworded with a newer title after its envelope was
  // saved. Read only the clause after the task ID, which stays stable.
  const marker = ` (${task.task_id})`;
  const end = line.indexOf(marker);
  if (end < 0 || !line.startsWith(`Task #${task.number} `)) return TASK_UPDATE;
  const clause = line.slice(end + marker.length);
  return DEPENDENCY_LABELS.find(([prefix]) => clause.startsWith(prefix))?.[1] ?? TASK_UPDATE;
}

function legacyNoticeAction(line, number) {
  if (line.startsWith(`All required sub-tasks of #${number} are done`)) return "subtasks complete";
  if (/^Agent @agent:\S+ failed while handling #\d+:/.test(line)) return "agent failed";
  return TASK_UPDATE;
}

function assignmentAction(operation, task, line, context) {
  const assignment = ` assigned you Build task #${task.number} — ${task.title}`;
  if (!task.number || line.length <= assignment.length || !line.endsWith(assignment)) return null;
  if (operation === `review-open-${task.task_id}`) return "review requested";
  if (operation.startsWith("review-revision-")) return "review updated";
  // The only automatic suffixes outside reviews describe prerequisite changes.
  // An assignment can also contain a note written by its sender.
  const details = context.replace(/^Prerequisite edges were removed: [^\n]+\. Removing an edge does not mark its task Done\.(?:\n\n|$)/, "");
  if (!details || /^Prerequisites closed without Done:\n(?:- #\d+ — [^\n]+\n)+\nRead each listed task with get_task[^\n]+decision needed\.$/.test(details)) {
    return "assigned";
  }
  return null;
}

function assignmentActor(sender) {
  if (!sender?.id) return "";
  // Older assignments carry the project even when the sender has no saved name.
  const projectName = sender.owner?.kind === "project" ? sender.owner.name : undefined;
  return { kind: "agent", agent_id: sender.id, name: sender.name, projectName };
}

function verdictActor(body, taskId, commentId) {
  const marker = "Structured verdict and batch (the reason is `reason`):\n";
  const payload = body.split(marker)[1];
  if (!payload) return "";
  try {
    const verdict = JSON.parse(payload);
    if (verdict?.task_id === taskId && verdict.verdict_comment_id === commentId) return verdict.reviewer || "";
  } catch {
    // Older deliveries and multipart batches may carry only the verdict headline.
  }
  return "";
}

function deliveredVerdict(operation, body, line, task) {
  const match = /^review-verdict:(tc-[a-z0-9]+):\d+$/i.exec(operation);
  if (!match) return null;
  const comment_id = match[1];
  const status = /^Review #\d+, revision \d+: (\w+)\./.exec(line)?.[1];
  const action = VERDICT_LABELS.get(status) || "review verdict";
  const actor = verdictActor(body, task.task_id, comment_id);
  return { ...task, action, actor, comment_id, verdict: VERDICT_LABELS.has(status) };
}

const hasAuthoredContent = (message) => Boolean(
  message.attachments?.length || message.secret_ids?.length || message.links?.length || message.options?.length,
);

function deliveredNotice(message, task) {
  if (hasAuthoredContent(message)) return null;
  const operation = String(message.operation_id || "");
  const body = String(message.body || "");
  const line = body.split("\n", 1)[0];
  if (!message.from_agent && operation.startsWith("task-dependency-notice-")) {
    return { ...task, action: dependencyLabel(line, task) };
  }
  const verdict = !message.from_agent && deliveredVerdict(operation, body, line, task);
  if (verdict) return verdict;
  const action = assignmentAction(operation, task, line, body.slice(line.length).trim());
  return action ? { ...task, action, actor: assignmentActor(message.from_agent) } : null;
}

/** Automatic task notices delivered as tracking updates or through task dispatch. */
export function chatTaskNoticeOf(message) {
  const task = message?.from_task;
  if (!task?.task_id || message.role !== "user" || message.from_webhook) return null;
  if (!isTaskNotice(message)) return deliveredNotice(message, task);
  return trackingNotice(message);
}

function trackingNotice(message) {
  const notice = taskNoticeOf(message);
  const action = actionPhrase(notice.action);
  if (action && action !== "completed the review") return notice;
  const replacement = action ? "review completed" : legacyNoticeAction(String(message.body || ""), notice.number);
  // Words this reader cannot name as a task event are Build's own notice about
  // the task, whose body says what happened (core/buildNoticeLine.js).
  return replacement === TASK_UPDATE && message.body ? null : { ...notice, action: replacement };
}

/** Where the line goes: the task's page, and the comment itself when the
 *  notice is about one. A conversation with no project to stand in writes no
 *  href, and the line draws as plain text rather than pointing nowhere. */
export function noticeHref(notice, place) {
  if (!place?.projectId || !notice?.task_id) return "";
  const base = hashFromRoute({
    name: "trackerTask",
    projectId: place.projectId,
    deviceId: place.deviceId ?? null,
    taskId: notice.task_id,
  });
  return notice.comment_id ? `${base}#comment-${encodeURIComponent(notice.comment_id)}` : base;
}

/** Where each part a reader can press goes. */
const PART_HREFS = Object.freeze({
  task: (notice, { href }) => href,
  who: (notice, { linkContext }) => linkContext && actorHref(notice.actor, linkContext),
  target: (notice, { linkContext }) => linkContext && notice.assignee && actorHref(notice.assignee, linkContext),
});
const PART_CLASSES = Object.freeze({ task: "thread-task-number", who: "thread-task-by", target: "thread-task-to", said: "thread-task-said" });

const partHtml = (notice, links) => ({ kind, text, hover }) => {
  const href = links && PART_HREFS[kind]?.(notice, links);
  return `<${href ? `a href="${esc(href)}"` : "span"} class="${PART_CLASSES[kind]}"${hover ? ` title="${esc(hover)}"` : ""}>${esc(text)}</${href ? "a" : "span"}>`;
};

const noticeLinkContext = (notice, place, workspaces) => {
  if (!place) return null;
  const identities = [notice.actor?.identity, notice.assignee_identity]
    .filter((identity) => identity?.agent_id)
    .reduce((byId, identity) => ({ ...byId, [identity.agent_id]: identity }), {});
  return { ...place, identities, workspaces };
};

const splitNoticeNames = (notice, context) => Boolean(context &&
  (notice.actor?.identity || notice.assignee_identity || actorHref(notice.actor, context)));

const noticeWrapHtml = (notice, said, href, hover, split) => {
  const attrs = `${hover} data-task-notice="${esc(notice.task_id)}"`;
  if (split || !href) return `<span class="${NOTICE_CLASS}"${attrs}>${said}</span>`;
  return `<a class="${NOTICE_CLASS}" href="${esc(href)}"${attrs}>${said}</a>`;
};

/**
 * The line: `Queue hardener moved #41 to “In review”`.
 *
 * ONE line, always (#323): one too long for its width ends in an ellipsis
 * (styles/tasks.css) rather than wrapping or stacking.
 *
 * It says who, what and which task, in names and words alone (#630). The title
 * is not on the line (#49): it is the heading of the page the link opens, and
 * it stays as hover text.
 */
export function taskNoticeLineHtml(notice, { place = null, agentLabels = {}, projectName = "", workspaces } = {}) {
  if (!notice?.task_id) return "";
  const reading = { agentLabels, projectName };
  const hover = ` title="${esc([noticeLineText(notice, reading), notice.title].filter(Boolean).join(" — "))}"`;
  const href = noticeHref(notice, place);
  const linkContext = noticeLinkContext(notice, place, workspaces);
  const split = splitNoticeNames(notice, linkContext);
  const said = noticeWords(notice, reading).map(partHtml(notice, split ? { href, linkContext } : null)).join("");
  return noticeWrapHtml(notice, said, href, hover, split);
}
