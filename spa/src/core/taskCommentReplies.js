// Reply previews read only the held timeline. Navigation belongs to a press,
// never to rendering or a cache repaint.
import { esc } from "./text.js";
import { markdownHtml } from "./markdown.js";
import { actorName } from "./trackerLineWords.js";
import { taskAvatarHtml } from "./taskAvatar.js";
import { ageText } from "./trackerChips.js";
import { agentFromGroups, agentModelBadgeHtml } from "./agentModelBadge.js";
import { wireAnswerJumps } from "./alertReplies.js";
import { createArrivalMark } from "./arrivalMark.js";
import { notifyError } from "./notify.js";

const replyModelBadgeHtml = (actor, context) => agentModelBadgeHtml(
  context.agentModels?.[actor?.agent_id] || agentFromGroups(context.agentGroups, actor?.agent_id),
);

export function commentReplyIndex(rows) {
  const comments = new Map();
  const replies = new Map();
  rows.filter((row) => row.type === "comment").forEach((row) => {
    comments.set(row.key, row);
    if (!row.replyTo) return;
    if (!replies.has(row.replyTo)) replies.set(row.replyTo, []);
    replies.get(row.replyTo).push(row.key);
  });
  return { comments, replies };
}

export const commentReplyExcerpt = (parent, context = {}) => markdownHtml(parent.body, {
  mode: "plain", limit: 120, identities: context.identities,
  place: { deviceId: context.deviceId, projectId: context.projectId },
});

export const commentReplyLabel = (parent, context = {}) => parent
  ? `Replying to ${actorName(parent.actor, context)} · ${commentReplyExcerpt(parent, context)}`
  : "Replying to a comment";

export function commentReplyHtml(row, context) {
  if (!row.replyTo) return '<div class="tracker-task-comment-reply" hidden></div>';
  const parent = context.replyIndex.comments.get(row.replyTo);
  if (!parent) return context.canSeekComment
    ? `<button class="tracker-task-comment-reply" type="button" data-comment-jump="${esc(row.replyTo)}">Reply to an earlier comment</button>`
    : '<div class="tracker-task-comment-reply">Reply to a comment</div>';
  const name = actorName(parent.actor, context);
  const when = parent.at ? `<span class="task-when" title="${esc(parent.at)}">${esc(ageText(parent.at))}</span>` : "";
  return `<button class="tracker-task-comment-reply" type="button" data-comment-jump="${esc(parent.key)}" aria-label="${esc(`Go to the comment by ${name}`)}">
    <span class="task-reply-head">${taskAvatarHtml(parent.actor, context)}<strong class="task-reply-author">${esc(name)}</strong>${replyModelBadgeHtml(parent.actor, context)}${when}</span>
    <span class="task-reply-excerpt">${esc(commentReplyExcerpt(parent, context))}</span>
  </button>`;
}

export const commentRepliesHtml = (row, context) => {
  const replies = context.replyIndex.replies.get(row.key) || [];
  const label = context.partialTimeline ? "Show reply" : `${replies.length} ${replies.length === 1 ? "reply" : "replies"}`;
  return replies.length
    ? `<button class="task-comment-replies" type="button" data-comment-jump="${esc(replies[0])}">${label}</button>`
    : '<div class="task-comment-replies" hidden></div>';
};

const commentRowIn = (host) => (id) => [...host.querySelectorAll(".task-comment[data-comment-id]")]
  .find((candidate) => candidate.dataset.commentId === id);

/** A page-owned activation handler. Stable buttons are wired after patching;
 *  no paint moves the scroller, and disposal cancels the arrival mark.
 *
 *  `host` scrolls the comments and `rowOf(id)` finds a drawn one. `reveal(id)`
 *  reads one that is not drawn: whether it is there now, or null when it has
 *  already told the reader why not. */
export function createTaskReplyNavigation(host, { reveal = () => false, rowOf = commentRowIn(host) } = {}) {
  const arrival = createArrivalMark("task-comment-target");
  let navigation = 0;
  const focus = (id) => {
    const row = rowOf(id);
    if (!row) return false;
    arrival.show(row);
    const head = host.querySelector(".task-page-head");
    const headroom = head?.getBoundingClientRect().height || 0;
    const top = host.scrollTop + row.getBoundingClientRect().top - host.getBoundingClientRect().top - host.clientTop - headroom - 12;
    host.scrollTo({ top: Math.max(0, top), behavior: "auto" });
    return true;
  };
  /** False when the comment is not to be found; null when there is nothing to
   *  say about it, as the reader was told or went elsewhere. */
  const seek = async (id) => {
    const requested = ++navigation;
    if (focus(id)) return true;
    const found = await reveal(id);
    if (requested !== navigation) return null;
    return found ? focus(id) : found;
  };
  const activate = (event) => void seek(event.currentTarget.dataset.commentJump).catch(() => {});
  const buttons = () => host.querySelectorAll(".task-comment-card button[data-comment-jump]");
  // The alert panel and a quoted question both open the original comment,
  // including a comment on an older page.
  async function go(id) {
    if (await seek(id) === false) notifyError("Could not find that comment", "");
  }
  const stopAnswers = wireAnswerJumps(host, ({ commentId }) => go(commentId), "task");
  return {
    go,
    wire() {
      buttons().forEach((button) => { button.onclick = activate; });
      // The keyed painter owns class attributes; keep a still-live arrival
      // mark until its timer finishes, without repeating the navigation.
      arrival.keep(host);
    },
    dispose() {
      navigation += 1;
      stopAnswers();
      buttons().forEach((button) => { button.onclick = null; });
      arrival.clear();
    },
  };
}
