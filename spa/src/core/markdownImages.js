// Markdown images load only for this button activation. Nothing is
// remembered across instances or cached repaints. Build attachments have their
// own renderer and never pass through this controller.
import { coverMedia } from "./mediaCover.js";
import { NOT_LOADED } from "./mediaPlaceholder.js";
import { safeImageSrc } from "./markdownWebLinks.js";

const HOST = ":is(.markdown, .thread-body, .task-comment-body, .plan, .thread-event-detail, .cc-body)";

/** What the card calls a picture: its text, or the file its address names. */
const nameOf = (button, src) =>
  button.dataset.mdImageAlt || new URL(src).pathname.split("/").at(-1) || new URL(src).hostname;

/** Put the picture where its button was, behind a loading card until it is
 *  here. The browser says only that it failed, never why. */
function activateImage(button, src) {
  const image = button.ownerDocument.createElement("img");
  image.setAttribute("alt", button.dataset.mdImageAlt || "");
  image.setAttribute("loading", "lazy");
  image.setAttribute("referrerpolicy", "no-referrer");
  if (button.dataset.mdImageTitle) image.setAttribute("title", button.dataset.mdImageTitle);
  // Set the network-bearing attribute last, after privacy and text attrs.
  const load = () => image.setAttribute("src", src);
  button.replaceWith(image);
  coverMedia(image, { loading: true, tag: "span", name: nameOf(button, src), failure: NOT_LOADED, onRetry: load });
  load();
}

/** Native button clicks include keyboard Enter/Space activation. Delegation
 * supports cached repaints, and cleanup removes the sole listener. */
export function installMarkdownImages(root = document) {
  const loaded = new WeakSet();
  const click = (event) => {
    const button = event.target?.closest?.("button.md-image-load");
    if (!button || !root.contains(button) || !button.closest(HOST)) return;
    // Button activation is distinct from following an enclosing image link,
    // including when hostile latent data makes the requested load invalid.
    event.preventDefault();
    event.stopPropagation();
    if (loaded.has(button)) return;
    const src = safeImageSrc(button.dataset.mdImageSrc);
    // HTTP is usable after consent in local development; the page CSP still
    // controls which transports may fetch in production. No origin is trusted.
    if (!src) return;
    loaded.add(button);
    activateImage(button, src);
  };
  root.addEventListener("click", click, true);
  return () => root.removeEventListener("click", click, true);
}
