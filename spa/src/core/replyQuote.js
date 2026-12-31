// A single line of quoted history. The host owns the jump (a sequence in
// chat, a comment id on a task). Omit target when the source is unavailable.
import { REPLY_MARK } from "./textIcons.js";
import { esc } from "./text.js";

export function replyQuoteHtml({ author, excerpt, target, href, label }) {
  const name = author ? `<strong>${esc(author)}:</strong> ` : "";
  const line = `<span aria-hidden="true">${REPLY_MARK} </span>${name}<span class="reply-excerpt">${esc(excerpt.replace(/\s+/g, " ").trim())}</span>`;
  const accessible = label ? ` aria-label="${esc(label)}"` : "";
  if (href) return `<a class="reply-quote" href="${esc(href)}"${accessible}>${line}</a>`;
  if (!target) return `<div class="reply-quote">${line}</div>`;
  return `<button type="button" class="reply-quote" data-quote-jump="${esc(target)}"${accessible}>${line}</button>`;
}
