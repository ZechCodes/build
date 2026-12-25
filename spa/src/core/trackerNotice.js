import { agentModelBadgeHtml } from "./agentModelBadge.js";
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
import { actionPhrase, actorName, columnName, quoted, shownName } from "./trackerLineWords.js";
import { harnessIconHtml } from "./harnessIcon.js";
import { projectInitial } from "./agentRailModel.js";
import { actorHref } from "./trackerIdentity.js";
import { isProjectActor } from "./projectActor.js";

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
  return { kind: "agent", agent_id: sender.id, name: sender.name };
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
  return { ...notice, action: replacement };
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

/**
 * What happened, with the detail the verb needs.
 *
 * "assigned" on its own leaves the reader asking the obvious question, and the
 * notice already carries the answer. Every other verb either needs nothing or
 * arrives as a phrase that carries its own ("moved to In review").
 */
export function noticeAction(notice, reading = {}) {
  const did = actionPhrase(notice?.action);
  // A phrase the bridge wrote already says where or to whom; saying it twice
  // is worse than not saying it at all.
  if (!did || /\bto\b/.test(did)) return did;
  const target = actionTarget(notice, noticeReading(notice, reading));
  return target ? `${did} to ${target}` : did;
}

const noticeReading = (notice, reading) => {
  const identity = notice?.assignee_identity;
  return identity ? { ...reading, identities: { ...reading.identities, [identity.agent_id]: identity } } : reading;
};

/** What the verb points at: the column a move landed in (its own field on the
 *  notice; the maintainer, 21:15Z: "What does 'moved by' mean? Moved where?"),
 *  or the person an assignment went to. */
function actionTarget(notice, reading) {
  if (notice?.to) return columnName(notice.to);
  if (!notice?.assignee) return "";
  const toWhom = actorName(notice.assignee, reading);
  if (!toWhom) return "";
  return toWhom.toLowerCase() === "you" ? "you" : toWhom;
}

/**
 * What happened, apart from what it happened to. A phrase that carries its
 * target ("moved to Done", "assigned to Agent 2") is cut at its "to", because
 * a column is quoted and a person is a name with a mark and a link.
 */
const TO = " to ";
const actionParts = (did) => {
  const at = did.indexOf(TO);
  return at === -1 ? { verb: did, target: "" } : { verb: did.slice(0, at), target: did.slice(at + TO.length) };
};

/**
 * How a verb reads after the number, and the word that introduces who did it.
 * The maintainer (#323): "#111 comment from <actor>" — a comment is a thing
 * somebody sent, so it is FROM them; everything else was done BY them.
 */
const NOTICE_VERBS = Object.freeze({ "commented on": Object.freeze({ said: "comment", by: "from" }) });
const noticeVerb = (verb) => NOTICE_VERBS[verb] || { said: verb, by: "by" };

/** Whom an assignment went to: a name, drawn as the actor's is. Anything
 *  else a verb points at — a column — is part of what happened. */
const namesAnAssignee = (notice) => notice.action === "assigned" && Boolean(notice.assignee);

/** What the verb points at, as the line says it: the column a move went to
 *  quoted, a person by the name the line shows for them. */
const MOVED = "moved";
const targetText = (verb, target) => (verb === MOVED ? quoted(target) : shownName(target));

/** The whole line as words: "#41 moved to “In review” by Queue hardener". */
export function noticeLineText(notice, reading = {}) {
  const { verb, target } = actionParts(noticeAction(notice, reading));
  const { said, by } = noticeVerb(verb);
  const who = actorName(notice?.actor, reading);
  return [`#${notice?.number ?? ""}`, said, target && `to ${targetText(verb, target)}`, who && `${by} ${shownName(who)}`]
    .filter(Boolean).join(" ");
}

const taggedNoticeActor = (actor) => typeof actor === "string" ? { kind: "agent", agent_id: actor.trim() } : actor;
const noticeAgentModel = (actor, reading) => reading.agentModels?.[taggedNoticeActor(actor)?.agent_id];

const noticeActorMarkHtml = (actor, reading) => {
  const tagged = taggedNoticeActor(actor);
  const identity = tagged?.identity || reading.identities?.[tagged?.agent_id] || noticeAgentModel(actor, reading);
  if (isProjectActor({ ...tagged, identity }, reading)) {
    return `<span class="thread-task-actor-mark is-project" aria-hidden="true">${esc(projectInitial(reading.projectName || "Build"))}</span>`;
  }
  const provider = identity?.provider;
  return provider ? `<span class="thread-task-actor-mark" aria-hidden="true">${harnessIconHtml(provider)}</span>` : "";
};

/** One name: the harness mark, then the agent's own name, its whole name as
 *  hover text. One name, one link. */
const namePartsHtml = (name, mark, agent) =>
  `${mark}<span class="thread-task-agent-name" title="${esc(name)}">${esc(shownName(name))}</span>${agentModelBadgeHtml(agent)}`;
const nameHtml = (name, mark, href, agent) => (href
  ? `<a class="thread-task-name" href="${esc(href)}">${namePartsHtml(name, mark, agent)}</a>`
  : `<span class="thread-task-name">${namePartsHtml(name, mark, agent)}</span>`);

/** One name on the line — the assignee, who did it — with the word that
 *  introduces it ("to", "by", "from"). */
const sectionHtml = (kind, word, name) =>
  `<span class="thread-task-${kind}">${word} ${name}</span>`;

/** What happened, with what it went to unless that is a name of its own:
 *  "moved to “Done”". */
const noticeSaidHtml = (said, target) => {
  const words = esc([said, target].filter(Boolean).join(" "));
  if (!words) return "";
  return `<span class="thread-task-said">${words}</span>`;
};

const noticeNumberHtml = (notice, taskHref) => {
  const number = `#${esc(String(notice.number ?? ""))}`;
  return taskHref
    ? `<a class="thread-task-number" href="${esc(taskHref)}">${number}</a>`
    : `<span class="thread-task-number">${number}</span>`;
};

const noticeAssigneeHtml = (notice, reading, linkContext) => {
  const assigneeReading = noticeReading(notice, reading);
  const assignee = actorName(notice.assignee, assigneeReading);
  const mark = noticeActorMarkHtml(notice.assignee, assigneeReading);
  return sectionHtml("to", "to", nameHtml(assignee, mark, linkContext && actorHref(notice.assignee, linkContext), noticeAgentModel(notice.assignee, reading)));
};

const noticeByHtml = (notice, word, who, reading, linkContext) => {
  if (!who) return "";
  const mark = noticeActorMarkHtml(notice.actor, reading);
  return sectionHtml("by", word, nameHtml(who, mark, linkContext && actorHref(notice.actor, linkContext), noticeAgentModel(notice.actor, reading)));
};

const noticeSpansHtml = (notice, did, who, reading, taskHref = "", linkContext = null) => {
  const { verb, target } = actionParts(did);
  const { said, by } = noticeVerb(verb);
  const toAssignee = Boolean(target) && namesAnAssignee(notice);
  return [
    noticeNumberHtml(notice, taskHref),
    noticeSaidHtml(said, target && !toAssignee ? `to ${targetText(verb, target)}` : ""),
    toAssignee ? noticeAssigneeHtml(notice, reading, linkContext) : "",
    noticeByHtml(notice, by, who, reading, linkContext),
  ].filter(Boolean).join(" ");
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
 * The line: `#41 moved to “In review” by Queue hardener`.
 *
 * ONE line, always (#323). The maintainer, on notices that took three lines
 * each — the action, "by" and the agent, then the workspace: each notice is
 * exactly one line, and one too long for its width ends in an ellipsis
 * (styles/tasks.css) rather than wrapping or stacking.
 *
 * The number leads and identifies the deep link. Then the line says what
 * happened, where it went, and who did it. The title is not on the line (#49):
 * it is the heading of the page the link opens, and it stays as hover text.
 */
export function taskNoticeLineHtml(notice, { place = null, agentLabels = {}, agentModels = {}, projectName = "", workspaces } = {}) {
  if (!notice?.task_id) return "";
  const reading = { agentLabels, agentModels, projectName };
  const did = noticeAction(notice, reading);
  const who = actorName(notice.actor, reading);
  const hover = ` title="${esc([noticeLineText(notice, reading), notice.title].filter(Boolean).join(" — "))}"`;
  const href = noticeHref(notice, place);
  const linkContext = noticeLinkContext(notice, place, workspaces);
  const splitNames = splitNoticeNames(notice, linkContext);
  const said = noticeSpansHtml(notice, did, who, reading, splitNames ? href : "", splitNames ? linkContext : null);
  return noticeWrapHtml(notice, said, href, hover, splitNames);
}
