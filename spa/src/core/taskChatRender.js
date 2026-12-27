// The task conversation's markup (#1665, under #1661): the frame, the header's
// identity line, and one element per transcript item.
//
// Everything here is a string made from cached data; core/taskChat.js mounts
// the frame once and patches the transcript by key, so a cache write changes
// only the items that say something new. Every class is under `.task-chat`:
// agent chat (#1664) draws the same furniture with its own classes, and the
// two agree on the metrics rather than on a stylesheet.
//
// Pure: HTML in, no DOM.

import { commentStampHtml } from "./taskReadReceipts.js";
import { commentReplyHtml } from "./taskCommentReplies.js";
import { commentReplyButtonHtml, commentCopyButtonHtml } from "./copyButton.js";
import { deviceChipHtml } from "./deviceChip.js";
import { inboxBackHtml, projectsBackHtml } from "./hostedChatHead.js";
import { taskAnswerHtml } from "./taskAnswerRows.js";
import { alertOutcomeHtml } from "./alertOutcome.js";
import { drawsAlert } from "./alertsDrawn.js";
import { keepsAlerts } from "./alertStore.js";
import { esc } from "./text.js";
import { chatAvatarHtml, chatDateLabel, chatDayKey, chatTimeHtml } from "./chatPresentation.js";
import { markdownHtml } from "./markdown.js";
import { taskAvatarHtml } from "./taskAvatar.js";
import { statusChipHtml } from "./trackerChips.js";
import { taskStatus } from "./trackerModel.js";
import { actorName } from "./trackerLineWords.js";
import { eventSentence } from "./trackerTimeline.js";
import { subtaskAddedHtml } from "./subtaskAdditionRender.js";
import { attachmentListHtml } from "./attachmentTiles.js";
import { taskBodyEditorHtml } from "./taskBodyEditor.js";
import { composerControlHtml, composerPreviewsHtml } from "./composer.js";
import { taskCommentSecretsHtml, taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { actionRunLabel, itemRowKeys } from "./taskChatModel.js";
import {
  ICON_SEND, ICON_AT_SIGN, ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT, ICON_EXTERNAL_LINK, ICON_BRANCH, ICON_TERMINAL,
} from "./icons.js";

export const REPLY_PLACEHOLDER = "Reply to task…";
export const OPEN_IN_PROJECT = "Open in project";

const taskBack = `<button type="button" class="task-chat-back" data-task-chat-back data-task-chat-single>${ICON_CHEVRON_LEFT}<span data-task-chat-back-label></span></button>`;
const taskCrumbs = (hosted) => `<span class="task-chat-rule" data-task-chat-single aria-hidden="true"></span>
  <nav class="task-chat-crumb" data-task-chat-crumb${hosted ? "" : " data-task-chat-single"} aria-label="Task"></nav>`;
const taskHeading = `<div class="task-chat-heading">
  <h2 class="task-chat-title" data-task-chat-title></h2>
  <div class="task-chat-details" data-task-chat-details>
    <div class="task-chat-facts">
      <div data-task-chat-meta></div>
      <p class="task-chat-identity" data-task-chat-identity hidden></p>
    </div>
    <div data-task-chat-request></div>
  </div>
</div>`;
const projectsBack = projectsBackHtml("task-chat-back");
const headerSlot = '<span class="task-chat-header-slot" data-task-chat-header-slot></span>';
const taskOpen = `<button type="button" class="task-chat-open" data-task-chat-open aria-label="${OPEN_IN_PROJECT}" title="${OPEN_IN_PROJECT}">${ICON_EXTERNAL_LINK}</button>`;

/// The bell and More (core/taskChatControls.js), once the task is here.
const taskActions = '<div data-task-chat-actions></div>';

const headerHtml = (hosted) => `<header class="task-chat-header">${hosted
  ? `<div class="task-chat-bar">${inboxBackHtml("task-chat-back", "data-task-chat-back data-task-chat-single")}${projectsBack}${taskCrumbs(hosted)}<div class="task-chat-header-actions">${taskActions}${taskOpen}${headerSlot}</div></div>${taskHeading}`
  : taskBack + taskCrumbs(hosted) + taskHeading + taskActions + headerSlot + taskOpen}</header>`;

const composerHtml = (inputId) => `<form class="task-chat-composer task-composer" data-task-composer>
  <label class="sr-only" for="${esc(inputId)}">Reply to this task</label>
  ${composerPreviewsHtml(inputId)}
  ${taskSecretFormStatusHtml}
  ${composerControlHtml({
    inputId, value: "", readOnly: false, placeholder: REPLY_PLACEHOLDER, attachable: true, glassy: true, voice: true,
    beforeAttach: `<div class="task-chat-mention">
        <button type="button" class="btn mini ghost task-chat-mention-press" data-task-chat-mention aria-label="Mention someone" title="Mention someone" aria-haspopup="menu" aria-expanded="false">${ICON_AT_SIGN}</button>
        <div class="task-chat-mention-menu" data-task-chat-mention-menu role="menu" hidden></div>
      </div>`,
    right: `<button class="btn mini" type="button" data-task-comment-discard hidden>Discard</button>
      <button type="submit" class="composer-send task-chat-send" data-task-chat-send aria-label="Send reply" title="Send reply" disabled>${ICON_SEND}</button>`,
  })}
</form>`;

/** Where the task's own message stands (core/taskChatMessage.js), above
 *  everything said about it. */
const taskMessageHtml = `<article class="task-chat-brief" data-task-chat-message aria-label="Task message" hidden>
      <div class="task-comment-card">
        <div data-task-chat-message-head></div>
        ${taskBodyEditorHtml}
        <div data-task-chat-message-content></div>
      </div>
    </article>`;

/** The frame, mounted once: the header, the related tasks that float under it
 *  (core/taskChatRelations.js), the scrolling transcript, and the reply box as
 *  the last child so the host's own column anchors it. */
export const taskChatFrameHtml = ({ inputId, hosted }) => `${headerHtml(hosted)}
<div data-task-chat-panels hidden></div>
<div class="task-chat-scroll" data-task-chat-scroll>
  <p class="task-chat-empty" data-task-chat-loading role="status" hidden>Loading task discussion…</p>
  <div data-task-chat-content>
    ${taskMessageHtml}
    <p class="task-chat-empty" data-task-chat-empty hidden>Nothing has been said on this task yet.</p>
    <button type="button" class="btn mini ghost task-chat-earlier" data-task-chat-earlier hidden>Show earlier messages</button>
    <ol class="task-chat-transcript" data-task-chat-transcript></ol>
  </div>
</div>
<div data-alert-panel hidden></div>
${composerHtml(inputId)}`;

/** `Build [Studio] / #1639`, for the single-panel header. The device chip is
 *  the chat bar's own. */
const crumbProjectHtml = ({ projectName, deviceName }) => (projectName
  ? `<span class="task-chat-crumb-project">${esc(projectName)}</span>${deviceName ? deviceChipHtml(deviceName) : ""}<span aria-hidden="true">/</span>` : "");

export const taskChatCrumbHtml = (task, context) => {
  const project = crumbProjectHtml(context);
  return `${project}<span class="task-chat-crumb-number">#${esc(String(task.number ?? ""))}</span>`;
};

const statusHtml = (task, context) => {
  const status = taskStatus(task);
  return status ? statusChipHtml(context.columns, status) : "";
};
const assigneeHtml = (assignee, context) => (assignee
  ? `<span class="task-chat-identity-agent">${taskAvatarHtml(assignee, context)}<span>${esc(actorName(assignee, context))}</span></span>`
  : '<span class="task-chat-identity-nobody">Unassigned</span>');
const branchHtml = (branch) => (branch
  ? `<span class="task-chat-identity-branch"><span class="task-chat-identity-dot" aria-hidden="true">·</span>${ICON_BRANCH}<span>${esc(branch)}</span></span>` : "");

/** The branch the task's work is on, beside the controls that say the rest. */
export const taskChatBranchHtml = (task) => branchHtml(task.links?.branches?.[0]);

/** Where the task stands, who it is with and its branch, while there is only a
 *  preview to open on. A preview does not say who holds the task, which is not
 *  the same as nobody. */
export const taskChatIdentityHtml = (task, context) => statusHtml(task, context)
  + (task.assignee === undefined ? "" : assigneeHtml(task.assignee, context))
  + taskChatBranchHtml(task);

const clock = (at) => {
  const date = new Date(at || "");
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
};
const timeHtml = (at) => {
  const said = clock(at);
  return said ? `<time class="task-chat-time" datetime="${esc(at)}" title="${esc(new Date(at).toLocaleString("en-US"))}">${esc(said)}</time>` : "";
};

function speakerHeadHtml(actor, context, saidHtml) {
  const name = actorName(actor, context);
  const avatar = actor?.kind === "user"
    ? chatAvatarHtml({ kind: "user", title: name })
    : taskAvatarHtml(actor, context);
  return `<div class="task-entry-head">
    <div class="task-comment-author">${avatar}<strong class="task-actor-name">${esc(name)}</strong></div>
    ${saidHtml}
  </div>`;
}
const commentHeadHtml = (item, context) => speakerHeadHtml(item.actor, context,
  `${item.row.pending ? '<span class="task-chat-time">Sending…</span>' : commentStampHtml(item.row, chatTimeHtml(item.row.at, context.now), context.domId)}${commentCopyButtonHtml(item.row)}${commentReplyButtonHtml(item.row, context)}`);

/** The day as well as the time once it was filed before today: no day line
 *  stands above the task's message to say it. */
function filedTimeHtml(at, now) {
  const day = chatDayKey(at);
  if (!day || day === chatDayKey(now)) return chatTimeHtml(at, now);
  return `<time class="chat-time" datetime="${esc(at)}" title="${esc(new Date(at).toLocaleString("en-US"))}">${esc(`${chatDateLabel(day, now)}, ${clock(at)}`)}</time>`;
}

/** Who filed the task, and when, with a comment's copy button. */
export const taskChatMessageHeadHtml = (task, context) => speakerHeadHtml(task.created_by, context,
  `${filedTimeHtml(task.created_at, context.now)}${commentCopyButtonHtml({ actor: task.created_by, body: task.body })}`);

function actionHeadHtml(item, context) {
  if (!item.head) return "";
  const name = actorName(item.actor, context);
  return `<div class="task-chat-head">${taskAvatarHtml(item.actor, context)}<strong class="task-chat-name">${esc(name)}</strong>${chatTimeHtml(item.rows[0].at, context.now)}</div>`;
}
const rowsAttribute = (item) => ` data-task-chat-rows="${esc(itemRowKeys(item).join(" "))}"`;

const bodyHtml = (row, context) =>
  // markdownHtml escapes all input before adding its fixed safe tag set.
  `<div class="task-chat-body task-comment-body markdown"${drawsAlert(row.alert)}>${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ markdownHtml(row.body, {
    place: { deviceId: context.deviceId, projectId: context.projectId }, identities: context.identities,
    taskLabelScope: JSON.stringify([context.deviceId, context.projectId, "chat", row.key]),
  })}</div>${attachmentListHtml(row.attachments, { stateOf: context.stateOf, className: "task-chat-attachments" })}${taskCommentSecretsHtml(row, context.taskSecrets)}${alertOutcomeHtml(context.deviceId, row.alert, (agentId) => context.agentLabels?.[agentId])}`;

const questionHtml = (row, context) => `<div class="task-chat-question">
    <p class="task-chat-question-label">Question for you</p>
    ${bodyHtml(row, context)}
    <div class="task-chat-question-actions"><button type="button" class="btn mini" data-task-chat-dismiss="${esc(row.key)}"${context.dismissingAsks.has(row.key) ? " disabled" : ""}>Dismiss</button></div>
  </div>`;

/** A bridge that keeps alerts asks through them (core/alertPanel.js). */
const asksHere = (item, context) => item.question && !keepsAlerts(context.deviceId);

const messageHtml = (item, context) =>
  `<li class="task-chat-item task-chat-message${item.head ? " has-head" : ""}${asksHere(item, context) ? " is-question" : ""}" id="${esc(context.domId)}-${esc(item.key)}"${rowsAttribute(item)}${item.row.pending ? " data-pending-task-comment" : ""}>
  <div class="task-comment-card${item.actor?.kind === "user" ? " task-chat-user-body" : ""}">
    ${commentHeadHtml(item, context)}
    ${commentReplyHtml(item.row, context)}
    ${asksHere(item, context) ? questionHtml(item.row, context) : bodyHtml(item.row, context)}
  </div>
</li>`;

const actionLineHtml = (row, context) =>
  `<li><span class="task-chat-run-text">${esc(eventSentence(row, context))}</span>${timeHtml(row.at)}</li>`;

/** One run of an agent's actions: a disclosure under the speaker heading. The
 *  list is always in the document, so opening it is a height the stylesheet
 *  animates, and closed it is inert: nothing in it takes focus or is read. */
function actionsHtml(item, context) {
  const open = context.openRuns.has(item.key);
  const region = `${context.domId}-${item.key.replace(/[^\w-]/g, "-")}`;
  return `<li class="task-chat-item task-chat-actions${item.head ? " has-head" : ""}${open ? " is-open" : ""}"${rowsAttribute(item)}>
  <div class="task-chat-column">
    ${actionHeadHtml(item, context)}
    <button type="button" class="task-chat-run" data-task-chat-run="${esc(item.key)}" aria-expanded="${open}" aria-controls="${esc(region)}">
      <span class="task-chat-run-glyph" aria-hidden="true">${ICON_TERMINAL}</span>
      <span class="task-chat-run-label">${esc(actionRunLabel(item))}</span>
      <span class="task-chat-run-chevron" aria-hidden="true">${ICON_CHEVRON_RIGHT}</span>
    </button>
    <div class="task-chat-run-clip" id="${esc(region)}"${open ? "" : " inert"}>
      <ol class="task-chat-run-list">${item.rows.map((row) => actionLineHtml(row, context)).join("")}</ol>
    </div>
  </div>
</li>`;
}

/** Who did it, then what. An addition is only what happened (#385). */
const eventTextHtml = ({ row, actor }, context) => (row.kind === "subtask_added" ? subtaskAddedHtml(row, context)
  : `<strong>${esc(actorName(actor, context))}</strong> ${esc(eventSentence(row, context))}`);

const eventHtml = (item, context) =>
  `<li class="task-chat-item task-chat-event"${rowsAttribute(item)}>
  <div class="task-chat-column"><span class="task-chat-event-text">${eventTextHtml(item, context)}</span>${timeHtml(item.row.at)}</div>
</li>`;

const dayHtml = (item) => `<li class="task-chat-day" role="separator" data-chat-day="${esc(item.key)}"><span>${esc(item.label)}</span></li>`;
const unreadHtml = () => '<li class="task-chat-unread" role="separator" data-task-chat-unread><span>Unread</span></li>';

const ITEM_HTML = Object.freeze({ message: messageHtml, answer: taskAnswerHtml, actions: actionsHtml, event: eventHtml, day: dayHtml, unread: unreadHtml });

/** One transcript item as one element's markup. */
export const taskChatItemHtml = (item, context) => ITEM_HTML[item.type](item, context);

/** The people a reply can name: everyone the task's record carries, as the
 *  `@agent:<id>` a comment mentions them by. */
export function taskChatMentionOptions(task, context) {
  const ids = new Set(Object.keys(context.identities || {}));
  if (task?.assignee?.kind === "agent" && task.assignee.agent_id) ids.add(task.assignee.agent_id);
  return [...ids].map((id) => ({ id, token: `@agent:${id}`, label: actorName({ kind: "agent", agent_id: id }, context) }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

export const taskChatMentionMenuHtml = (options) => (options.length
  ? options.map((option) => `<button type="button" role="menuitem" class="task-chat-mention-option" data-task-chat-mention-option="${esc(option.token)}">${esc(option.label)}</button>`).join("")
  : '<p class="task-chat-mention-none">No one to mention on this task yet.</p>');
