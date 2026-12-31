// The markup of the small buttons on what a message holds: copy, and wrap for
// code. Drawn with the content rather than added after it, so a repaint finds
// the same button in the same place and leaves its focus alone. The presses are
// core/copyControls.js.
//
// Text to copy rides the button, escaped into one attribute, so a repaint that
// changes the words changes what is copied with them. Code needs none: its block
// already holds it whole.

import { ICON_CHECK, ICON_COPY, ICON_REPLY, ICON_WRAP_TEXT } from "./icons.js";
import { codeWraps } from "./codeWrap.js";
import { secretSummary } from "./sentSecrets.js";
import { esc } from "./text.js";

export const COPY_TEXT_ATTRIBUTE = "data-copy-text";

/// An icon with no whitespace around its shapes: a selection dragged over the
/// button has nothing in it to pick up.
const bare = (icon) => icon.replace(/<!--[\s\S]*?-->/g, "").replace(/>\s+</g, "><").trim();
const COPY_ICONS = bare(ICON_COPY) + bare(ICON_CHECK);
const WRAP_ICON = bare(ICON_WRAP_TEXT);

const buttonHtml = (className, name, attributes, icons) =>
  `<button type="button" class="copy-button ${className}" aria-label="${name}" title="${name}"${attributes}>${icons}</button>`;

const copyTextAttribute = (text) => ` ${COPY_TEXT_ATTRIBUTE}="${esc(text)}"`;

const wrapButtonHtml = (also = "") =>
  buttonHtml(`md-code-wrap${also}`, "Wrap long lines", ` aria-pressed="${codeWraps()}"`, WRAP_ICON);

/** Wrap, then copy: what stands over a block of code. */
export const codeButtonsHtml = () => wrapButtonHtml() + buttonHtml("md-code-copy", "Copy code", "", COPY_ICONS);

/** The same pair for a file's source in the attachment preview. The text is
 *  given with `provideCopyText`; a `cut` file has only its start to copy, and prose wraps
 *  whatever the reader chose for code. */
export const sourceButtonsHtml = ({ cut = false, wraps = true } = {}) => (wraps ? wrapButtonHtml(" attachment-document-action") : "")
  + buttonHtml("md-code-copy attachment-document-action", cut ? "Copy the part shown" : "Copy file", "", COPY_ICONS);

const provided = new WeakMap();

/** Give a button text too long to ride on it as an attribute. */
export const provideCopyText = (button, text) => void provided.set(button, text);
export const providedCopyText = (button) => provided.get(button)?.();

export const branchCopyButtonHtml = (label, ref) =>
  buttonHtml("commit-copy", `Copy ${esc(label)} branch`, copyTextAttribute(ref), COPY_ICONS);

export const commitCopyButtonHtml = (label, oid) =>
  buttonHtml("commit-copy", `Copy ${esc(label)} commit ID`, copyTextAttribute(oid), COPY_ICONS);

export const quoteCopyButtonHtml = (text) =>
  buttonHtml("md-quote-copy", "Copy quote", copyTextAttribute(text), COPY_ICONS);

/** Preserve the original Markdown. For a secret-only message copy just the names. */
export function messageCopyButtonHtml(markdown, secrets) {
  const text = markdown || secretSummary(secrets);
  return text ? buttonHtml("message-copy", "Copy message", copyTextAttribute(text), COPY_ICONS) : "";
}

/** The same for a comment on a task, when an agent wrote it: one working on it
 *  or the project's own. */
export const commentCopyButtonHtml = (row, context) =>
  row.actor && row.actor.kind !== "user" ? messageCopyButtonHtml(row.body, context.taskSecrets?.hidden ? null : row.secrets) : "";

const REPLY_ICON = bare(ICON_REPLY);

const replyButtonHtml = (id, review = false) => {
  const attribute = review ? "data-review-reply" : "data-reply-to";
  return `<button type="button" class="message-reply${review ? " task-comment-reply" : ""}" ${attribute}="${esc(id)}" aria-label="Reply" title="Reply">${REPLY_ICON}</button>`;
};

export const commentReplyButtonHtml = (row, context, review = false) =>
  row.pending || context.taskFinished || context.readOnly || context.readOnlyReview ? "" : replyButtonHtml(row.key, review);

// Keep the pair together in a header or floated beside a continuation.
export const messageButtonsHtml = (markdown, replyId, secrets) => replyId
  ? `<div class="message-actions">${messageCopyButtonHtml(markdown, secrets)}${replyButtonHtml(replyId)}</div>`
  : messageCopyButtonHtml(markdown, secrets);
