// The selected message lives in the surface's draft. Updating the preview
// never replaces the text field, its selection, or the attachment tray.
import { secretSummary } from "./sentSecrets.js";
import { ICON_X } from "./icons.js";
import { replyQuoteHtml } from "./replyQuote.js";
import { markdownHtml } from "./markdown.js";

export function replyExcerpt(body, attachments, place, identities, secrets) {
  const words = markdownHtml(body || "", { mode: "plain", limit: 120, place, identities });
  if (words) return words;
  const file = attachments?.[0];
  return file?.mime?.startsWith("audio/") ? "Voice message" : file?.name || secretSummary(secrets) || "Attachment";
}

export function mountReplyComposer(field, change) {
  const box = field.closest(".composer");
  const preview = document.createElement("div");
  preview.className = "composer-reply";
  preview.hidden = true;
  preview.setAttribute("aria-live", "polite");
  box.before(preview);
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.setAttribute("aria-label", "Cancel reply");
  cancel.title = "Cancel reply";
  cancel.innerHTML = ICON_X;
  let shown = "";
  function sync(reply) {
    const html = reply ? replyQuoteHtml(reply) : "";
    if (shown === html) return;
    shown = html;
    preview.hidden = !reply;
    preview.innerHTML = html;
    if (reply) preview.append(cancel);
  }
  function choose(reply) {
    if (field.readOnly || field.disabled) return;
    change(reply);
    sync(reply);
    field.focus({ preventScroll: true });
  }
  cancel.onclick = () => choose(null);
  const escape = event => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || preview.hidden) return;
    event.preventDefault();
    choose(null);
  };
  const host = box.parentElement;
  host.addEventListener("keydown", escape);
  return { sync, choose, dispose() { host.removeEventListener("keydown", escape); preview.remove(); } };
}
