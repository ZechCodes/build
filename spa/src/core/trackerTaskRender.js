// The task page, as HTML: the task, its timeline, the composer, and the rail
// of everything about it that can be changed.
//
// The rail starts with editable details and links; the close or reopen action
// sits at the bottom. Assigning sits low because it starts an agent, and a
// control that starts work should not be the first thing under a thumb.
//
// Pure: HTML in, no DOM, no app imports. core/trackerTaskPage.js mounts it.

import { taskBodyEditorHtml } from "./taskBodyEditor.js";
import { pendingTaskSecretChips, taskSecretChipsHtml, taskSecretFormStatusHtml } from "./taskSecretRender.js";
import { esc } from "./text.js";
import { markdownHtml } from "./markdown.js";
import { hashFromRoute } from "./router.js";
import { columnsOf, PRIORITIES, stateLabel } from "./trackerModel.js";
import { taskAvatarHtml } from "./taskAvatar.js";
import { actorIdentityHtml, actorHref } from "./trackerIdentity.js";
import { watchButtonHtml } from "./watchToggle.js";
import { eventSentence, eventTaskLink } from "./trackerTimeline.js";
import { advisoryReviewHtml, reviewNoticeText } from "./taskReviewOpinion.js";
import { taskUnreadKey } from "./trackerUnread.js";
import { ageHtml, ageText, assigneeHtml, labelsHtml, numberHtml, stateMarkHtml } from "./trackerChips.js";
import { composerPartIds } from "./composer.js";
import { attachmentListHtml } from "./attachmentTiles.js";
import { ICON_REPLY } from "./icons.js";
import { fieldTraits } from "./fieldTraits.js";
import { commentReplyIndex, commentReplyHtml, commentRepliesHtml } from "./taskCommentReplies.js";
import { taskWorkReviewHtml } from "./taskWorkReview.js";
import { taskReviewSummaryHtml, taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
import { parentBreadcrumbHtml } from "./taskSubtaskSectionRender.js";

/** Whether the cached greeting says this bridge has sub-tasks (#1228): the
 *  section, the breadcrumb, and the reviews row moving into the section. */
export const hasSubtasks = (context = {}) => context.subtaskSupport?.subtasks === true;

/** The head: what the task is called, and the two facts that are independent
 *  of each other — is it still open, and where does it stand on the board.
 *
 *  `watch` comes from the cached task. A cold page offers the control before
 *  this device has greeted. */
export const taskHeadHtml = (task, context = {}) => `<header class="task-page-head">
    ${parentBreadcrumbHtml(task, context)}
    <div class="task-page-marks">
      ${stateMarkHtml(task)}<span class="task-page-state">${esc(stateLabel(task.state))}</span>
      ${numberHtml(task)}
      ${taskReviewSummaryHtml(taskReviewSummaryFor(task, context.review), context.reviewSupport)}
      ${ageHtml(task.updated_at)}
      ${context.watch ? watchButtonHtml(context.watch) : ""}
    </div>
    <h1 class="task-page-title">${esc(task.title)}</h1>
    ${hasSubtasks(context) ? "" : taskWorkReviewHtml(task, context)}
    ${task.labels?.length ? `<div class="task-page-labels">${labelsHtml(task.labels)}</div>` : ""}
  </header>`;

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

const taskMarkdownScope = (context, kind, id) => JSON.stringify([context.deviceId, context.projectId, kind, id]);

/** The body, as markdown. A task with an empty body says so rather than
 *  leaving a gap a reader has to interpret. */
export const taskBodyHtml = (task, context = {}) =>
  task.body
    // markdownHtml escapes all input before adding its fixed safe tag set.
    ? `<div class="task-page-body markdown">${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ taskMarkdownHtml(task.body, context, true, taskMarkdownScope(context, "body", task.id))}</div>`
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
export const taskAttachmentsHtml = (attachments) =>
  attachmentListHtml(attachments, { className: "task-page-attachments" });

const whenHtml = (row) => (row.pending ? "<span class=\"task-when\">Sending…</span>" : row.at ? `<span class="task-when" title="${esc(row.at)}">${esc(ageText(row.at))}</span>` : "");

const reviewVerdictHtml = (opinion, support) => ({
  approve: '<span class="task-review-verdict" data-verdict="approve">Approved</span>',
  request_changes: '<span class="task-review-verdict" data-verdict="request_changes">Requested changes</span>',
  reject: support?.reject ? '<span class="task-review-verdict" data-verdict="reject">Rejected</span>' : "",
})[opinion?.verdict] || "";
const reviewAnchorHtml = (anchor) => anchor
  ? `<button class="btn" type="button" data-review-anchor="${esc(JSON.stringify(anchor))}">` +
    `${esc(anchor.path)} · ${esc(anchor.side)} line ${esc(anchor.line)}</button>` : "";
const snapshotLabel = (snapshotId, snapshots) => {
  if (!snapshotId) return "";
  const snapshot = (snapshots || []).find((saved) => saved.id === snapshotId);
  return snapshot?.number ? `Revision ${esc(snapshot.number)}` : "Earlier revision";
};
const reviewMetadataHtml = (row, context) => {
  const snapshotId = row.opinion?.snapshot_id || row.anchor?.snapshot_id;
  const verdict = reviewVerdictHtml(row.opinion, context.reviewSupport);
  const label = snapshotLabel(snapshotId, context.reviewSnapshots);
  const snapshot = label ? `<span>${label}</span>` : "";
  const place = reviewAnchorHtml(row.anchor);
  const empty = !snapshot && !verdict && !place;
  return `<div class="task-review-comment-meta"${empty ? " hidden" : ""}>${snapshot}${verdict}${advisoryReviewHtml(row, context)}${place}</div>`;
};

const reservesReadOnlyReply = (row, context) => context.readOnlyReview && Boolean(row.anchor || row.opinion || row.replyTo);

const commentReplyButtonHtml = (row, context) =>
  !context.readOnlyReview && (row.anchor || row.opinion || row.replyTo)
    ? `<button class="task-comment-reply" type="button" data-review-reply="${esc(row.key)}" aria-label="Reply" title="Reply">${ICON_REPLY}</button>`
    : "";

const commentHeaderHtml = (row, context) =>
  `<div class="task-entry-head"${reservesReadOnlyReply(row, context) ? " data-review-reply-footprint" : ""}>
    <div class="task-comment-author">${taskAvatarHtml(row.actor, context)}<strong>${actorIdentityHtml(row.actor, context)}</strong></div>
    ${whenHtml(row)}${commentReplyButtonHtml(row, context)}
  </div>`;

/// The id an action line in a conversation lands on: a comment is linked as
/// `#comment-<id>` (core/trackerActionLine.js), so the row has to answer to it.
const commentSecretsHtml = (row, context) => row.pending
  ? pendingTaskSecretChips(row.secrets) : taskSecretChipsHtml(row.secrets, context.taskSecrets);
const commentIdentityAttribute = row => row.pending ? " data-pending-task-comment" : "";
const commentHtml = (row, context) => `<li class="task-entry task-comment${row.replyTo ? " task-comment-indented" : ""}${row.mentionsUser ? " task-comment-mentioned" : ""}" id="comment-${esc(row.key)}" data-comment-id="${esc(row.key)}"${commentIdentityAttribute(row)}>
    <div class="task-comment-card">
      ${commentHeaderHtml(row, context)}
      ${reviewMetadataHtml(row, context)}
      ${reviewNoticeText(row, context) ? `<p class="task-review-service-notice">${esc(reviewNoticeText(row, context))}</p>` : ""}
      ${commentReplyHtml(row, context)}
      <div class="task-comment-body markdown">${/* nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format */ taskMarkdownHtml(row.body, context, false, taskMarkdownScope(context, "comment", row.key))}</div>
      ${attachmentListHtml(row.attachments, { className: "task-comment-attachments" }) || '<div class="thread-attachments task-comment-attachments" hidden></div>'}
      ${commentSecretsHtml(row, context)}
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
  const href = hashFromRoute({ name: "trackerTask", deviceId: context.deviceId, projectId: context.projectId, taskId: link.taskId });
  return `${esc(sentence.slice(0, at))}<a class="task-event-task" href="${esc(href)}">${esc(link.text)}</a>${esc(sentence.slice(at + link.text.length))}`;
}

const eventHtml = (row, context) => `<li class="task-entry task-event">
    <span class="task-event-dot" aria-hidden="true"></span>
    <span class="task-event-text"><strong>${actorIdentityHtml(row.actor, context, { icon: true })}</strong> ${eventDetailHtml(row, context)}</span>
    ${whenHtml(row)}
  </li>`;

/** One keyed element per entry, including the unread divider. Keeping the
 *  divider separate lets it arrive and leave without replacing its comment. */
const timelineRowPart = (row, context) => ({
  name: row.key,
  html: row.type === "comment" ? commentHtml(row, context) : eventHtml(row, context),
});

const timelineEntryParts = (row, context) => {
  const entry = timelineRowPart(row, context);
  if (context.unreadFrom == null || context.unreadFrom !== taskUnreadKey(row.key)) return [entry];
  return [{ name: `unread:${row.key}`, html: '<li class="thread-unread-line task-unread-line" role="separator"><span>New</span></li>' }, entry];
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
  return rows.flatMap((row) => {
    const parts = timelineEntryParts(row, context);
    const revision = rowRevision(row, context.reviewSnapshots || [], rowIndex);
    if (!revision || revision.id === previous) return parts;
    previous = revision.id;
    return [{ name: `revision:${revision.id}:${row.key}`, html: `<li class="task-review-revision-divider" role="separator"><span>Revision ${esc(revision.number)}</span></li>` }, ...parts];
  });
}

/** Rows retain their nodes while metadata, reference labels and ages change;
 *  the mounted page patches these entries with the shared keyed list painter. */
export function timelineParts(rows, context) {
  if (!rows.length) return { frame: `<p class="empty task-empty">Nothing has happened on this task yet.</p>`, rows: [] };
  const anchor = context.anchorRows || [];
  const index = commentReplyIndex([...anchor, ...rows]);
  const parts = (items) => context.reviewSupport?.reject ? revisionTimelineParts(items, { ...context, replyIndex: index })
    : items.flatMap((row) => timelineEntryParts(row, { ...context, replyIndex: index }));
  return {
    frame: '<ul class="task-timeline"></ul>',
    rows: [...parts(anchor), ...timelineGapParts(context, anchor.length > 0), ...parts(rows)],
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
const commentParts = composerPartIds(COMMENT_INPUT_ID);

/**
 * The comment box.
 *
 * The send press is enabled by a draft OR by a tray with something in it: a
 * comment that is only a screenshot is a comment.
 */
/// The paperclip, the hidden picker and the drop mask.
export const commentAttachHtml = () => `<div class="composer-bar">
      <div class="composer-actions">
        <input type="file" id="${commentParts.file}" class="composer-file" multiple hidden>
        <div class="composer-attach" id="${commentParts.attach}"></div>
      </div>
    </div>
    <div class="composer-dropmask" aria-hidden="true"><span>Drop to attach</span></div>`;

/// Whether the send press can be pressed. A comment that is only a screenshot
/// is a comment, so a tray with something in it is as good as a draft.
export const canComment = (draft, busy, hasFiles) => !busy && (Boolean(draft.trim()) || hasFiles);

/// What the send press says.
export const commentSendLabel = (busy) => (busy ? "sending…" : "Comment");

const commentFieldHtml = (draft, busy) =>
  `<textarea id="${COMMENT_INPUT_ID}" rows="3" ${fieldTraits("prose")} placeholder="Comment on this task"${busy ? " disabled" : ""}>${esc(draft)}</textarea>`;

/// The tray the attached files sit in, above the box.
export const commentTrayHtml = () => `<div class="composer-tray" id="${commentParts.tray}" hidden></div>`;

/// The box in its frame. The frame is there on every bridge, so a greeting
/// keeps the same textarea and tray as the page repaints under the reader (#153).
const commentBoxHtml = (draft, busy) => `${commentTrayHtml()}
    <div class="task-comment-field composer attachable task-comment-box">
      ${commentFieldHtml(draft, busy)}
      ${commentAttachHtml()}
    </div>`;

export const composerHtml = (draft, busy, hasFiles = false) => `<form class="task-composer" data-task-composer>
    <label class="sr-only" for="${COMMENT_INPUT_ID}">Comment on this task</label>
    ${commentBoxHtml(draft, busy)}
    ${taskSecretFormStatusHtml}
    <div class="row task-composer-row">
      <button class="btn mini" type="button" data-task-comment-discard hidden>Discard</button>
      <button class="btn primary" type="submit"${canComment(draft, busy, hasFiles) ? "" : " disabled"}>${commentSendLabel(busy)}</button>
    </div>
  </form>`;

// ---- the rail ---------------------------------------------------------------

const railSection = (title, inner) => `<section class="task-rail-section"><h2>${esc(title)}</h2>${inner}</section>`;

/** Close and reopen, and nothing else on this control. Closing a task stops
 *  nothing and starts nothing — it says the work is over — so the button says
 *  only that. */
const stateControlHtml = (task, busy) => `<div class="task-rail-action">
  <button class="btn" type="button" data-task-state${busy ? " disabled" : ""}>${task.state === "closed" ? "Reopen task" : "Close task"}</button>
</div>`;

const selectSection = (id, title, optionsHtml, busy) => `<section class="task-rail-section">
  <h2 id="${esc(id)}-label">${esc(title)}</h2>
  <select id="${esc(id)}" aria-labelledby="${esc(id)}-label"${busy ? " disabled" : ""}>${optionsHtml}</select>
</section>`;

const columnOptionsHtml = (columns, status) =>
  columnsOf(columns)
    .map((column) => `<option value="${esc(column.id)}"${column.id === status ? " selected" : ""}>${esc(column.name)}</option>`)
    .join("");

const priorityOptionsHtml = (priority) =>
  PRIORITIES.map(
    (candidate) => `<option value="${esc(candidate.id)}"${candidate.id === priority ? " selected" : ""}>${esc(candidate.label)}</option>`,
  ).join("");

const linkRowHtml = (row) =>
  row.route
    ? `<li class="task-link"><a href="${esc(hashFromRoute(row.route))}">${esc(row.label)}</a></li>`
    : `<li class="task-link"><code title="${esc(row.title || row.label)}">${esc(row.label)}</code></li>`;

const linksHtml = (rows) =>
  rows.length
    ? `<ul class="task-links">${rows.map(linkRowHtml).join("")}</ul>`
    : `<p class="sub">Nothing linked yet. A dispatch links the workspace and the conversation it made.</p>`;

/**
 * The rail.
 *
 * Every control here writes one field, so each one is the smallest verb that
 * says what it means: `tasks.close`/`tasks.reopen` for the state,
 * `tasks.update` for the column, the labels and the priority, and
 * `tasks.assign` for who holds it. The page never sends a whole record.
 */
function taskRailDetailsHtml(task, context) {
  const { columns, links, labelsDraft, busy } = context;
  const assigneeLink = task.assignee && actorHref(task.assignee, context);
  return `<div class="task-rail-details">
    ${selectSection("task-status", "Status", columnOptionsHtml(columns, task.status), busy)}
    ${railSection("Labels", `<input id="task-labels" type="text" ${fieldTraits("identifier")} placeholder="bug, ui" value="${esc(labelsDraft)}"${busy ? " disabled" : ""} />
      <p class="sub">Comma separated.</p>`)}
    ${selectSection("task-priority", "Priority", priorityOptionsHtml(task.priority), busy)}
    ${railSection("Assignee", `${assigneeLink
      ? `<div class="task-assignee-current">${actorIdentityHtml(task.assignee, context, { icon: true })}</div>` : ""}
      <button class="btn task-assign-open" type="button" data-task-assign="${esc(task.id)}"${busy ? " disabled" : ""}>${assigneeLink ? "Change assignee" : assigneeHtml(task.assignee, context)}</button>`)}
    ${railSection("Links", linksHtml(links))}
  </div>`;
}

const waitingOnRegion = '<div class="task-waiting-on" data-task-waiting-on hidden></div>';
// A parent's asking sub-tasks (core/taskSubtaskAsks.js fills it, #1229).
const subtaskAsksRegion = '<div data-task-subtask-asks hidden></div>';

export function taskRailHtml(task, context) {
  return `<aside class="task-rail" aria-label="About this task">${subtaskAsksRegion}${taskRailDetailsHtml(task, context)}${waitingOnRegion}${stateControlHtml(task, context.busy)}</aside>`;
}

/** The page's frame: the column the task reads down, which the rail follows. */
export const TASK_PAGE_FRAME = '<div class="task-page"><div class="task-page-main"></div><aside class="task-rail" aria-label="About this task"></aside></div>';

/**
 * The page as parts, in order, for a surface that repaints only the parts
 * that changed (core/partPatch.js): `main` fills the frame's column, `rail`
 * follows it, and `timeline` fills the list the `timeline` part stands up.
 *
 * The comment box is painted once per frame and never again: its draft,
 * whether it is sending, whether it can be sent and whether it takes files are
 * all updated in place by the page, so the textarea is one node per mount and
 * nothing stands up a new one under the reader (#153).
 */
export const isReviewTask = (task, context = {}) => Boolean(task?.review_summary || task?.legacy_review || context.review);
export const taskPageFrame = (review) => review
  ? '<div class="task-page review-task-template"><div class="task-page-main"></div><aside class="task-rail" aria-label="About this task"></aside></div>' : TASK_PAGE_FRAME;
export const REVIEW_COMMENTS_FRAME = '<aside class="task-review-comments" aria-label="Review comments"><h2>Comments</h2><div data-review-feedback-host></div><ul class="task-timeline"></ul><div data-review-task-composer></div></aside>';

const TASK_BODY_PREVIEW = '<div data-task-body-preview></div>';
const taskBodySection = (review, content) => review
  ? `<details class="task-review-description"><summary>Description</summary>${content}</details>`
  : `<section>${content}</section>`;
const bodySecrets = (task, context) => ({
  name: "secret-chips",
  html: context.pendingBody
    ? `<div role="status" data-pending-task-body>Saving body…${pendingTaskSecretChips(context.pendingBody.refs)}</div>`
    : taskSecretChipsHtml(task.secrets, context.taskSecrets),
});
const taskBodyParts = (task, context) => [{ name: "description", html: taskBodyHtml(task, context) }, bodySecrets(task, context)];
const bodyRegion = (review, parts = []) => ({
  name: "body", html: taskBodySection(review, taskBodyEditorHtml + TASK_BODY_PREVIEW.replace("</div>",
    parts.map(({ html }) => html).join("") + "</div>")),
});

function reviewPageParts(task, context) {
  const readOnlyReview = Boolean(task.legacy_review || (context.review && context.review.mode !== "pull_request"));
  const timeline = timelineParts(context.rows, { ...context, readOnlyReview });
  return {
    main: [
      { name: "review", html: '<section data-task-review></section>', key: "review" },
      bodyRegion(true),
      { name: "timeline", key: "review-comments", html: REVIEW_COMMENTS_FRAME },
    ],
    rail: [
      { name: "asks", html: subtaskAsksRegion, key: "asks" },
      { name: "rail", html: taskRailDetailsHtml(task, context) },
      { name: "waiting", html: waitingOnRegion, key: "waiting" },
      { name: "state", html: stateControlHtml(task, context.busy) },
    ],
    body: [
      ...taskBodyParts(task, context),
      { name: "attachments", html: taskAttachmentsHtml(task.attachments) },
    ],
    comments: [{ name: "composer", html: composerHtml(context.draft, context.sending, context.hasFiles), key: "composer" }],
    timeline: timeline.rows,
  };
}

/** Where the page's Sub-tasks section mounts (core/taskSubtasksPage.js):
 *  kept, and filled in place. */
export const SUBTASKS_REGION = '<div class="task-subtasks-host" data-task-subtasks></div>';
const subtaskParts = (context) => (hasSubtasks(context) ? [{ name: "subtasks", html: SUBTASKS_REGION, key: "subtasks" }] : []);

export function taskPageParts(task, context) {
  if (isReviewTask(task, context)) return reviewPageParts(task, context);
  const timeline = timelineParts(context.rows, { ...context, parent: task.parent });
  return {
    main: [
      { name: "head", html: taskHeadHtml(task, context) },
      bodyRegion(false),
      { name: "attachments", html: taskAttachmentsHtml(task.attachments) },
      ...subtaskParts(context),
      { name: "review", html: '<section data-task-review hidden></section>', key: "review" },
      { name: "timeline", html: timeline.frame },
      {
        name: "composer",
        html: composerHtml(context.draft, context.sending, context.hasFiles),
        key: "composer",
      },
    ],
    rail: [
      { name: "asks", html: subtaskAsksRegion, key: "asks" },
      { name: "rail", html: taskRailDetailsHtml(task, context) },
      { name: "waiting", html: waitingOnRegion, key: "waiting" },
      { name: "state", html: stateControlHtml(task, context.busy) },
    ],
    body: taskBodyParts(task, context),
    timeline: timeline.rows,
  };
}

/** The whole page, as one string. */
export function taskPageHtml(task, context) {
  if (isReviewTask(task, context)) {
    const parts = reviewPageParts(task, context);
    const main = parts.main.map((part) => {
      if (part.name === "body") return bodyRegion(true, parts.body).html;
      if (part.name !== "timeline") return part.html;
      return part.html.replace("</ul>", `${parts.timeline.map((row) => row.html).join("")}</ul>`)
        .replace('<div data-review-task-composer></div>', `<div data-review-task-composer>${parts.comments[0].html}</div>`);
    }).join("");
    return `<div class="task-page review-task-template"><div class="task-page-main">${main}</div>${taskRailHtml(task, context)}</div>`;
  }
  return `<div class="task-page">
    <div class="task-page-main">
      ${taskHeadHtml(task, context)}
      ${bodyRegion(false, taskBodyParts(task, context)).html}
      ${taskAttachmentsHtml(task.attachments)}
      ${subtaskParts(context).map((part) => part.html).join("")}
      <section data-task-review hidden></section>
      ${timelineHtml(context.rows, { ...context, parent: task.parent })}
      ${composerHtml(context.draft, context.sending, context.hasFiles)}
    </div>
    ${taskRailHtml(task, context)}
  </div>`;
}

/** A task this device cannot answer for yet — never opened here, or gone. */
export const taskMissingHtml = () => `<div class="empty gone"><h2>This task is not here</h2>
  <p>It may belong to another project, or it may have been read on another machine.</p></div>`;
