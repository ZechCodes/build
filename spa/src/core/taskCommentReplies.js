// Reply previews read only the held timeline. Navigation belongs to a press,
// never to rendering or a cache repaint.
import { esc } from "./text.js";
import { replyQuoteHtml } from "./replyQuote.js";
import { replyExcerpt, mountReplyComposer } from "./replyComposer.js";
import { actorName } from "./trackerLineWords.js";
import { wireAnswerJumps } from "./alertReplies.js";
import { createArrivalMark } from "./arrivalMark.js";
import { notifyError } from "./notify.js";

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

function commentQuote(parent, context) {
  return {
    message_id: parent.key, author: actorName(parent.actor, context),
    excerpt: replyExcerpt(parent.body, parent.attachments, context, context.identities, context.taskSecrets?.hidden ? null : parent.secrets),
  };
}

export function mountCommentReply(field, saved) {
  const composer = mountReplyComposer(field, reply => saved.chooseReply(reply));
  return {
    ...composer,
    select(key, context) {
      const row = [...context.rows, ...(context.anchorRows || [])].find(item => item.key === key);
      if (row) composer.choose({ ...commentQuote(row, context), selection: crypto.randomUUID() });
    },
  };
}

export function commentReplyHtml(row, context) {
  if (!row.replyTo) return "";
  const parent = context.replyIndex?.comments.get(row.replyTo);
  const target = parent || context.canSeekComment ? row.replyTo : null;
  const quote = parent ? commentQuote(parent, context) : cachedQuote(row, context, target);
  const label = quote.author ? `Go to the comment by ${quote.author}` : null;
  return replyQuoteHtml({ ...quote, target, label });
}

function cachedQuote(row, context, target) {
  if (!row.replyQuote) return { excerpt: target ? "Reply to an earlier comment" : "Reply to a comment" };
  const { author, excerpt } = row.replyQuote;
  return { author, excerpt: replyExcerpt(excerpt, [], context, context.identities) };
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
  const activate = (event) => void seek(event.currentTarget.dataset.commentJump || event.currentTarget.dataset.quoteJump).catch(() => {});
  const buttons = () => [...host.querySelectorAll(".task-comment-card button[data-comment-jump], .task-comment-card > button[data-quote-jump]")]
    .filter(button => !button.closest("[data-alert-answer]"));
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
