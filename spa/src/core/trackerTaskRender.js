// The task page, its timeline and the composer, rendered from cached data.

import { commentStampHtml } from "./taskReadReceipts.js";
import { commentCopyButtonHtml, commentReplyButtonHtml } from "./copyButton.js";
import { taskBodyEditorHtml } from "./taskBodyEditor.js";
import { pendingTaskSecretChips, taskCommentSecretsHtml, taskSecretChipsHtml, taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { taskAnswerHtml, withTaskAnswers } from "./taskAnswerRows.js";
import { alertOutcomeHtml } from "./alertOutcome.js";
import { drawsAlert } from "./alertsDrawn.js";
import { keepsAlerts } from "./alertStore.js";
import { esc } from "./text.js";
import { markdownHtml } from "./markdown.js";
import { hashFromRoute } from "./router.js";
import { groupSubtaskAdditions } from "./subtaskAdditionGroups.js";
import { subtaskAddedHtml, taskEventLinkHtml } from "./subtaskAdditionRender.js";
import { isFinished, taskOutcomeLabel, taskStatus } from "./trackerModel.js";
import { taskAvatarHtml } from "./taskAvatar.js";
import { actorIdentityHtml, actorHref } from "./trackerIdentity.js";
import { eventSentence, eventTaskLink } from "./trackerTimeline.js";
import { advisoryReviewHtml, reviewNoticeText } from "./taskReviewOpinion.js";
import { reviewAnchorHtml, opinionPart, reviewHistoryParts } from "./taskReviewTimeline.js";
import { taskUnreadKey } from "./trackerUnread.js";
import { ageHtml, ageText, numberHtml, stateMarkHtml, statusChipHtml, taskStalledHtml } from "./trackerChips.js";
import { composerControlHtml, composerPreviewsHtml } from "./composer.js";
import { attachmentListHtml } from "./attachmentTiles.js";
import { ICON_SEND } from "./icons.js";
import { commentReplyIndex, commentReplyHtml, commentRepliesHtml } from "./taskCommentReplies.js";
import { taskLinkedReviewsHtml } from "./taskWorkReview.js";
import { taskReviewSummaryHtml, taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
import { compactTaskBreadcrumbContents, parentBreadcrumbHtml } from "./taskSubtaskSectionRender.js";
import { taskHeaderActionsHtml, taskMetaHtml } from "./trackerTaskHeader.js";
import { taskHeaderLinksHtml } from "./trackerTaskLinks.js";
import { toolbarTaskAncestryHtml } from "./toolbarRender.js";

/** Whether the cached greeting says this bridge has sub-tasks (#1228): the
 *  strip and the parent breadcrumb. */
export const hasSubtasks = (context = {}) => context.subtaskSupport?.subtasks === true;

export const taskHeadingMarksHtml = (task, context) => {
  const review = isReviewTask(task, context);
  const reviewMark = taskReviewSummaryHtml(taskReviewSummaryFor(task, context.review), context.reviewSupport);
  const ancestry = toolbarTaskAncestryHtml({ route: context.route });
  const marks = review
    ? `${ancestry}<span>Review #${esc(task.number)}</span>${context.review ? "" : reviewMark}`
    : `${ancestry}${numberHtml(task)}
      ${stateMarkHtml(task)}<span class="task-page-state">${esc(taskOutcomeLabel(task))}</span>
      ${reviewMark}
      ${ageHtml(task.updated_at)}`;
  return `<div class="task-page-marks">${marks}${taskStalledHtml(task)}</div>`;
};

export const taskHeadWorkHtml = (task, context) =>
  isReviewTask(task, context) ? "" : taskLinkedReviewsHtml(task, context);

export const taskOpeningPreviewHtml = (task, columns) => task ? `<header class="task-page-head">
  <div class="task-head-content">
    <div class="task-page-marks">${numberHtml(task)}${statusChipHtml(columns, taskStatus(task))}</div>
    <h1 class="task-page-title">${esc(task.title)}</h1>
    <p role="status">Loading task details…</p>
  </div>
</header>` : "";

export const taskHeadHtml = (task, context = {}, live = false) => `<header class="task-page-head">
  <div class="task-head-content${isReviewTask(task, context) ? " task-review-title" : ""}">
    <div data-task-head-parent data-task-head-detail>${parentBreadcrumbHtml(task, context)}</div>
    <div class="task-head-row">
      <div data-task-head-marks data-task-head-detail>${taskHeadingMarksHtml(task, context)}</div>
      <div class="task-head-compact" inert>
        <nav class="task-head-compact-breadcrumb" aria-label="Task breadcrumb">${compactTaskBreadcrumbContents(task, context)}</nav>
        <div class="task-head-short-title" aria-hidden="true">${esc(task.title)}</div>
      </div>
      ${taskHeaderActionsHtml(task, context)}
    </div>
    <h1 class="task-page-title">${esc(task.title)}</h1>
    <div class="task-head-details" data-task-head-detail>
      ${taskMetaHtml(task, context, live)}
      <div data-task-header-links>${live ? "" : taskHeaderLinksHtml(task, context)}</div>
      <div data-task-head-work>${taskHeadWorkHtml(task, context)}</div>
      <div class="task-subtasks-host" data-review-subtask-asks hidden></div>
    </div>
  </div>
</header>`;

const headPart = (task, context) => ({ name: "head", html: taskHeadHtml(task, context, true), key: "head" });

/** Markdown written on this task, read from where the page stands: the project
 *  a `#42` in it means, and every actor the task carries, departed ones too
 *  (#229). */
const taskMarkdownHtml = (text, context, taskItems = false, taskLabelScope) =>
  markdownHtml(text, {
    place: { deviceId: context.deviceId, projectId: context.projectId },
    identities: context.identities,
    taskItems,
    taskLabelScope,
  });

/** The chat can be open beside the page on one task. What it names is its own:
 *  `domId` is the chat's, and the page has none. */
const bodyIn = ({ domId }, name) => (domId ? `${domId}-${name}` : name);
const taskMarkdownScope = (context, kind, id) => JSON.stringify([context.deviceId, context.projectId, kind, id]);

/** The body, as markdown. A task with an empty body says so rather than
 *  leaving a gap a reader has to interpret. */
export const taskBodyHtml = (task, context = {}) =>
  task.body
    // markdownHtml escapes all input before adding its fixed safe tag set.
    ? `<div class="task-page-body markdown">${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ taskMarkdownHtml(task.body, context, true, taskMarkdownScope(context, bodyIn(context, "body"), task.id))}</div>`
    : `<p class="task-page-body empty">No description.</p>`;

/**
 * The files filed with the task (#57).
 *
 * Deliberately the conversation's own tiles (core/attachmentTiles.js), down to
 * `data-attachment-path`: one attachment story in this client rather than two.
 * That is what lets `wireThreadAttachments` fill these and open them in the one
 * lightbox — the loading, the refusal and the wire-went-away deferral are all
 * already written, and a second copy of them would be a second set of answers
 * about one failure.
 *
 * `src` is left empty and filled by that wiring, because the page is a string
 * and the bytes are a round trip away.
 */
export const taskAttachmentsHtml = (attachments, { stateOf } = {}) =>
  attachmentListHtml(attachments, { stateOf, className: "task-page-attachments" });

function whenHtml(row) {
  if (row.pending) return '<span class="task-when">Sending…</span>';
  if (!row.at) return "";
  const age = ageText(row.at);
  const suffix = row.readers && age.endsWith(" ago") ? " data-ago" : "";
  return `<span class="task-when" title="${esc(row.at)}"${suffix}>${esc(age)}</span>`;
}

const reviewVerdictHtml = (opinion, support) => ({
  approve: '<span class="task-review-verdict" data-verdict="approve">Approved</span>',
  request_changes: '<span class="task-review-verdict" data-verdict="request_changes">Requested changes</span>',
  reject: support?.reject ? '<span class="task-review-verdict" data-verdict="reject">Rejected</span>' : "",
})[opinion?.verdict] || "";
const snapshotLabel = (snapshotId, snapshots) => {
  if (!snapshotId) return "";
  const snapshot = (snapshots || []).find((saved) => saved.id === snapshotId);
  return snapshot?.number ? `Revision ${esc(snapshot.number)}` : "Earlier revision";
};
const reviewMetadataHtml = (row, context) => {
  const snapshotId = context.conversationRevision || rowSnapshotId(row);
  const verdict = reviewVerdictHtml(row.opinion, context.reviewSupport);
  const label = snapshotLabel(snapshotId, context.reviewSnapshots);
  const snapshot = label ? `<span>${label}</span>` : "";
  if (context.opinionEvent && !row.anchor) return '<div class="task-review-comment-meta" hidden></div>';
  const place = reviewAnchorHtml(row, context);
  const empty = !snapshot && !verdict && !place;
  return `<div class="task-review-comment-meta"${empty ? " hidden" : ""}>${snapshot}${verdict}${advisoryReviewHtml(row, context)}${place}</div>`;
};

const reservesReadOnlyReply = (row, context) => context.readOnlyReview && Boolean(row.anchor || row.opinion || row.replyTo);

/** A bridge that keeps alerts asks through them, not through comment mentions. */
const mentionsStand = (context) => !keepsAlerts(context.deviceId);

const commentDismissButtonHtml = (row, context) => row.askPending && mentionsStand(context) && !context.taskFinished && !context.readOnly
  ? `<button class="btn mini" type="button" data-task-ask-dismiss="${esc(row.key)}"${context.dismissingAsks?.has(row.key) ? " disabled" : ""}>Dismiss</button>`
  : "";

const commentHeaderHtml = (row, context, opening = false) =>
  `<div class="task-entry-head"${reservesReadOnlyReply(row, context) ? " data-review-reply-footprint" : ""}>
    <div class="task-comment-author">${taskAvatarHtml(row.actor, context)}<strong>${actorIdentityHtml(row.actor, context, { openChat: true })}</strong></div>
    ${commentStampHtml(row, whenHtml(row), context)}${opening ? '<span class="review-opening-author">Author</span>' : ""}${commentCopyButtonHtml(row, context)}${opening ? "" : commentReplyButtonHtml(row, context, Boolean(row.anchor || row.opinion || row.replyTo))}${commentDismissButtonHtml(row, context)}
  </div>`;

/// The id an action line in a conversation lands on: a comment is linked as
/// `#comment-<id>` (core/trackerActionLine.js), so the row has to answer to it.
const commentIdentityAttribute = row => row.pending ? " data-pending-task-comment" : "";
const commentHtml = (row, context) => `<li class="task-entry task-comment${row.replyTo ? " task-comment-indented" : ""}${row.mentionsUser && mentionsStand(context) ? " task-comment-mentioned" : ""}" id="comment-${esc(row.key)}" data-comment-id="${esc(row.key)}"${commentIdentityAttribute(row)}>
    <div class="task-comment-card">
      ${commentHeaderHtml(row, context)}
      ${reviewMetadataHtml(row, context)}
      ${reviewNoticeText(row, context) ? `<p class="task-review-service-notice">${esc(reviewNoticeText(row, context))}</p>` : ""}
      ${row.replyTo && row.replyTo === context.adjacentComment ? "" : commentReplyHtml(row, context)}
      <div class="task-comment-body markdown"${drawsAlert(row.alert)}>${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ taskMarkdownHtml(row.body, context, false, taskMarkdownScope(context, "comment", row.key))}</div>
      ${attachmentListHtml(row.attachments, { stateOf: context.stateOf, className: "task-comment-attachments" }) || '<div class="thread-attachments task-comment-attachments" hidden></div>'}
      ${taskCommentSecretsHtml(row, context.taskSecrets)}
      ${alertOutcomeHtml(context.deviceId, row.alert, (agentId) => context.agentLabels?.[agentId])}
      ${commentRepliesHtml(row, context)}
    </div>
  </li>`;

/** An event is one line: who, what they did, and when. It is history, so it is
 *  drawn quieter than a comment — but never hidden, because "the board moved
 *  and nobody said anything" is exactly what a timeline is for. */
const assignedDetailHtml = (row, context) =>
  `assigned this to ${row.payload?.assignee ? actorIdentityHtml(row.payload.assignee, context, { icon: true }) : "nobody"}`;

const workspaceMentionHtml = (workspaceId, context) => {
  const workspace = (context.links || []).find((link) => link.kind === "workspace" && link.workspaceId === workspaceId);
  const label = esc(workspace?.label || workspaceId);
  return workspace?.route ? `<a href="${esc(hashFromRoute(workspace.route))}">${label}</a>` : label;
};

const dispatchedDetailHtml = (row, context) => {
  const agent = actorIdentityHtml({ kind: "agent", agent_id: row.payload.agent_id }, context, { icon: true });
  const where = row.payload.workspace_id ? ` in ${workspaceMentionHtml(row.payload.workspace_id, context)}` : "";
  return `started ${agent}${where} on this`;
};

const linkedWorkspaceHtml = (row, context) =>
  `linked workspace ${workspaceMentionHtml(row.payload.workspace_id, context)}`;

const eventDetailHtml = (row, context) => {
  if (row.kind === "assigned") return assignedDetailHtml(row, context);
  if (row.kind === "dispatched" && row.payload?.agent_id) return dispatchedDetailHtml(row, context);
  if (row.kind === "linked" && row.payload?.workspace_id) return linkedWorkspaceHtml(row, context);
  return eventSentenceHtml(row, context);
};

/** The sentence, with the `#N` it names (a sub-task, or a parent) opening
 *  that task (#1228). */
function eventSentenceHtml(row, context) {
  const sentence = eventSentence(row, context);
  const link = eventTaskLink(row, context);
  const at = link ? sentence.indexOf(link.text) : -1;
  if (at < 0) return esc(sentence);
  return `${esc(sentence.slice(0, at))}${taskEventLinkHtml(link, context)}${esc(sentence.slice(at + link.text.length))}`;
}

/** Who did it, then what. An addition is only what happened (#385). */
const eventTextHtml = (row, context) => (row.kind === "subtask_added" ? subtaskAddedHtml(row, context)
  : `<strong>${actorIdentityHtml(row.actor, context, { icon: true })}</strong> ${eventDetailHtml(row, context)}`);

const rowKeysAttribute = (row) => (row.rowKeys ? ` data-row-keys="${esc(row.rowKeys.join(" "))}"` : "");

const eventHtml = (row, context) => `<li class="task-entry task-event"${rowKeysAttribute(row)}>
    <span class="task-event-dot" aria-hidden="true"></span>
    <span class="task-event-text">${eventTextHtml(row, context)}</span>
    ${whenHtml(row)}
  </li>`;

/** One keyed element per entry, including the unread divider. Keeping the
 *  divider separate lets it arrive and leave without replacing its comment. */
const timelineRowPart = (row, context) => ({
  name: row.key,
  html: row.type === "comment" ? commentHtml(row, context) : eventHtml(row, context),
});

const timelineEntryParts = (row, context, previous) => {
  if (row.type === "answer") return [{ name: row.key, html: taskAnswerHtml(row, context) }];
  const unread = context.unreadFrom != null && context.unreadFrom === taskUnreadKey(row.key);
  const adjacentComment = !unread && previous?.type === "comment" ? previous.key : null;
  const verdict = context.review?.mode === "pull_request" && reviewVerdictHtml(row.opinion, context.reviewSupport);
  const entry = timelineRowPart(row, { ...context, adjacentComment, opinionEvent: Boolean(verdict) });
  const parts = verdict ? [opinionPart(row, context, verdict, snapshotLabel(row.opinion.snapshot_id, context.reviewSnapshots)), entry] : [entry];
  if (!unread) return parts;
  return [{ name: `unread:${row.key}`, html: '<li class="thread-unread-line task-unread-line" role="separator"><span>Unread</span></li>' }, ...parts];
};

const rowSnapshotId = (row) => row?.opinion?.snapshot_id || row?.anchor?.snapshot_id || row?.payload?.snapshot_id;
function inheritedRevisionId(row, rowIndex) {
  let current = row;
  const seen = new Set();
  while (current && !seen.has(current.key)) {
    const id = rowSnapshotId(current);
    if (id) return id;
    seen.add(current.key);
    current = rowIndex.get(current.replyTo);
  }
  return null;
}

const rowRevision = (row, snapshots, rowIndex) => {
  const id = inheritedRevisionId(row, rowIndex);
  if (id) return snapshots.find((saved) => saved.id === id);
  if (!row.at) return null;
  return snapshots.findLast((saved) => saved.created_at && saved.created_at <= row.at);
};

function revisionTimelineParts(rows, context) {
  let previous = null;
  const rowIndex = new Map(rows.map((row) => [row.key, row]));
  const revisionOf = (row) => rowRevision(row, context.reviewSnapshots || [], rowIndex);
  const divides = (first, row) => revisionOf(first)?.id !== revisionOf(row)?.id;
  return groupSubtaskAdditions(rows, { boundary: context.unreadFrom, divides }).flatMap((row, i, shown) => {
    const revision = revisionOf(row);
    const divider = revision && revision.id !== previous;
    const parts = timelineEntryParts(row, context, divider ? null : shown[i - 1]);
    if (!divider) return parts;
    previous = revision.id;
    return [{ name: `revision:${revision.id}:${row.key}`, html: `<li class="task-review-revision-divider" role="separator"><span>Revision ${esc(revision.number)}</span></li>` }, ...parts];
  });
}

function conversationParts(rows, context, split) {
  const rowIndex = new Map(rows.map(row => [row.key, row]));
  const history = reviewHistoryParts(context);
  const parts = [];
  let cursor = 0;
  function append(items) {
    const grouped = groupSubtaskAdditions(items, { boundary: context.unreadFrom });
    let previous = null;
    for (const row of grouped) {
      while (cursor < history.length && history[cursor].at <= Date.parse(row.at)) {
        parts.push(history[cursor++]);
        previous = null;
      }
      const conversationRevision = inheritedRevisionId(row, rowIndex);
      parts.push(...timelineEntryParts(row, { ...context, conversationRevision }, previous));
      previous = row;
    }
  }
  append(rows.slice(0, split));
  parts.push(...timelineGapParts(context, split > 0));
  append(rows.slice(split));
  return parts.concat(history.slice(cursor));
}

/** Rows retain their nodes while metadata, reference labels and ages change;
 *  the mounted page patches these entries with the shared keyed list painter. */
export function timelineParts(rows, context) {
  const anchor = context.anchorRows || [];
  const history = [...anchor, ...rows];
  const drawn = withTaskAnswers(history, context, rows[0]);
  if (!drawn.length && !context.review) return { frame: `<p class="empty task-empty">Nothing has happened on this task yet.</p>`, rows: [] };
  const index = commentReplyIndex(history);
  const split = anchor.length && rows.length ? drawn.indexOf(rows[0]) : 0;
  if (context.review) return {
    frame: '<ul class="task-timeline"></ul>',
    rows: conversationParts(drawn, { ...context, replyIndex: index }, split),
  };
  const parts = (items) => context.reviewSupport?.reject ? revisionTimelineParts(items, { ...context, replyIndex: index })
    : groupSubtaskAdditions(items, { boundary: context.unreadFrom }).flatMap((row, i, shown) => timelineEntryParts(row, { ...context, replyIndex: index }, shown[i - 1]));
  return {
    frame: '<ul class="task-timeline"></ul>',
    rows: [...parts(drawn.slice(0, split)), ...timelineGapParts(context, split > 0), ...parts(drawn.slice(split))],
  };
}

function timelineGapParts(context, anchored) {
  const parts = anchored ? [{ name: "history-gap", html: '<li class="task-history-gap" data-task-history-gap>Newer entries are not loaded between this comment and the latest history.</li>' }] : [];
  if (context.timelineMore) parts.push({ name: "history-more", html: '<li class="task-history-more"><button type="button" class="btn mini" data-task-timeline-older>Older history</button></li>' });
  return parts;
}

/** The timeline: comments and events interleaved, ascending, in the order the
 *  bridge answered them. Never re-sorted here — see core/trackerTimeline.js. */
export function timelineHtml(rows, context) {
  const { frame, rows: parts } = timelineParts(rows, context);
  return parts.length ? frame.replace("</ul>", `${parts.map((part) => part.html).join("")}</ul>`) : frame;
}

/// The ids `mountComposerAttachments` reads on the comment box. The textarea
/// keeps the id it always had, so everything already addressing it still does.
export const COMMENT_INPUT_ID = "task-comment";

/**
 * The comment box.
 *
 * The send press is enabled by a draft OR by a tray with something in it: a
 * comment that is only a screenshot is a comment.
 */
/// Whether the send press can be pressed. A comment that is only a screenshot
/// is a comment, so a tray with something in it is as good as a draft.
export const canComment = (draft, busy, hasFiles) => !busy && (Boolean(draft.trim()) || hasFiles);

/// The send button is an arrow; this is what it says to a pointer and a reader.
export const commentSendLabel = (busy) => (busy ? "Sending…" : "Comment");

const taskCommentBarHtml = (draft, busy, hasFiles) => `<div class="task-comment-dock" data-task-comment-navigation>
<div class="task-comment-bar" data-task-comment-bar>
  <div data-alert-panel hidden></div>
  <form class="task-composer" data-task-composer>
    <label class="sr-only" for="${COMMENT_INPUT_ID}">Comment on this task</label>
    ${composerPreviewsHtml(COMMENT_INPUT_ID)}
    ${taskSecretFormStatusHtml}
    ${composerControlHtml({
      inputId: COMMENT_INPUT_ID, value: draft, readOnly: busy, placeholder: "Comment on this task",
      attachable: true, glassy: true, voice: true,
      right: `<button class="btn mini" type="button" data-task-comment-discard hidden>Discard</button>
        <button class="btn primary composer-send" type="submit" aria-label="${commentSendLabel(busy)}" title="${commentSendLabel(busy)}"${canComment(draft, busy, hasFiles) ? "" : " disabled"}>${ICON_SEND}</button>`,
    })}
  </form>
</div>
</div>`;

export const TASK_COMMENT_BAR = taskCommentBarHtml("", false, false);

export const TASK_PAGE_FRAME = '<div class="task-page"><div class="task-page-main"></div></div>';
export const isReviewTask = (task, context = {}) => Boolean(task?.review_summary || task?.legacy_review || context.review);
export const taskPageFrame = (review) => review
  ? '<div class="task-page review-task-template"><div class="task-page-main"></div></div>' : TASK_PAGE_FRAME;
export const REVIEW_COMMENTS_FRAME = '<aside class="task-review-comments" aria-label="Review comments"><ul class="task-timeline"></ul><div data-review-decision></div></aside>';


const taskBodySection = (review, content) => review
  ? `<article class="task-review-description">${content}</article>`
  : `<section>${content}</section>`;
const bodySecrets = (task, context) => ({
  name: "secret-chips",
  html: context.pendingBody
    ? `<div role="status" data-pending-task-body>Saving body…${pendingTaskSecretChips(context.pendingBody.refs)}</div>`
    : taskSecretChipsHtml(task.secrets, context.taskSecrets),
});
function bodyDescription(task, context) {
  const html = taskBodyHtml(task, context);
  if (!task.body) return html;
  const id = esc(bodyIn(context, `task-body-content-${task.id}`));
  return `<div class="task-body-disclosure" data-task-body-disclosure>
    <div id="${id}" data-task-body-clip>${html}</div>
    <button class="btn mini" type="button" data-task-body-toggle aria-expanded="true" aria-controls="${id}" hidden>Show less</button>
  </div>`;
}

const taskBodyParts = (task, context) => [{ name: "description", html: bodyDescription(task, context) }, bodySecrets(task, context)];
/** The task's own message in the chat (core/taskChatMessage.js): what was
 *  written and what was attached, and nothing in place of either. */
export const taskMessageParts = (task, context) => [
  ...taskBodyParts(task, context).slice(task.body ? 0 : 1),
  { name: "attachments", html: taskAttachmentsHtml(task.attachments, context) },
];
const bodyRegion = (review, parts = []) => ({
  name: "body", html: taskBodySection(review, taskBodyEditorHtml +
    `<div data-task-body-preview${review ? ' class="task-comment-card"' : ""}>${parts.map(({ html }) => html).join("")}</div>`),
});

function reviewPageParts(task, context) {
  const readOnlyReview = Boolean(task.legacy_review || (context.review && context.review.mode !== "pull_request"));
  const timeline = timelineParts(context.rows, { ...context, taskId: task.id, readOnlyReview, taskFinished: isFinished(task) });
  return {
    main: [
      headPart(task, context),
      { name: "review", html: '<section data-task-review></section>', key: "review" },
      bodyRegion(true),
      { name: "timeline", key: "review-comments", html: REVIEW_COMMENTS_FRAME },
    ],
    body: [
      { name: "opening", html: commentHeaderHtml({ actor: task.created_by, body: task.body, secrets: task.secrets, at: task.created_at }, context, true) },
      ...taskBodyParts(task, context),
      { name: "attachments", html: taskAttachmentsHtml(task.attachments, context) },
    ],
    timeline: timeline.rows,
  };
}

/** Where the page's Sub-tasks section mounts (core/taskSubtasksPage.js):
 *  kept, and filled in place. */
export const SUBTASKS_REGION = '<div class="task-subtasks-host" data-task-subtasks hidden></div>';
const subtaskParts = (context) => (hasSubtasks(context) ? [{ name: "subtasks", html: SUBTASKS_REGION, key: "subtasks" }] : []);

export function taskPageParts(task, context) {
  if (isReviewTask(task, context)) return reviewPageParts(task, context);
  const timeline = timelineParts(context.rows, { ...context, taskId: task.id, parent: task.parent, taskFinished: isFinished(task) });
  return {
    main: [
      headPart(task, context),
      bodyRegion(false),
      { name: "attachments", html: taskAttachmentsHtml(task.attachments, context) },
      ...subtaskParts(context),
      { name: "review", html: '<section data-task-review hidden></section>', key: "review" },
      { name: "timeline", html: timeline.frame },
    ],
    body: taskBodyParts(task, context),
    timeline: timeline.rows,
  };
}

/** The whole page, as one string. */
export function taskPageHtml(task, context) {
  const bar = taskCommentBarHtml(context.draft, context.sending, context.hasFiles);
  if (isReviewTask(task, context)) {
    const parts = reviewPageParts(task, context);
    const main = parts.main.map((part) => {
      if (part.name === "head") return taskHeadHtml(task, context);
      if (part.name === "body") return bodyRegion(true, parts.body).html;
      if (part.name !== "timeline") return part.html;
      return part.html.replace("</ul>", `${parts.timeline.map((row) => row.html).join("")}</ul>`);
    }).join("");
    return `<div class="task-page review-task-template"><div class="task-page-main">${main}</div></div>${bar}`;
  }
  return `<div class="task-page">
    <div class="task-page-main">
      ${taskHeadHtml(task, context)}
      ${bodyRegion(false, taskBodyParts(task, context)).html}
      ${taskAttachmentsHtml(task.attachments, context)}
      ${subtaskParts(context).map((part) => part.html).join("")}
      <section data-task-review hidden></section>
      ${timelineHtml(context.rows, { ...context, taskId: task.id, parent: task.parent, taskFinished: isFinished(task) })}
    </div>
  </div>${bar}`;
}

/** A task this device cannot answer for yet — never opened here, or gone. */
export const taskMissingHtml = () => `<div class="empty gone"><h2>This task is not here</h2>
  <p>It may belong to another project, or it may have been read on another machine.</p></div>`;
