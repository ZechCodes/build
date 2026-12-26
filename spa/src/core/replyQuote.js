// A single line of quoted history. The host owns the jump (a sequence in
// chat, a comment id on a task). Omit target when the source is unavailable.
import { esc } from "./text.js";

export function replyQuoteHtml({ author, excerpt, target, label }) {
  const name = author ? `<strong>${esc(author)}:</strong> ` : "";
  const line = `<span aria-hidden="true">↩ </span>${name}<span class="reply-excerpt">${esc(excerpt.replace(/\s+/g, " ").trim())}</span>`;
  if (!target) return `<div class="reply-quote">${line}</div>`;
  const accessible = label ? ` aria-label="${esc(label)}"` : "";
  return `<button type="button" class="reply-quote" data-quote-jump="${esc(target)}"${accessible}>${line}</button>`;
}
