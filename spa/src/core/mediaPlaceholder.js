// The one card that stands in for a picture or a video the page cannot show
// yet, or at all: in a chat, on a task, in the full-screen viewer, in Files,
// in a review and in Markdown.
//
// Three phases. "loading" is bytes on their way. "waiting" is a request that
// nothing carried, asked again when the computer is back. "failed" gives a
// reason and a Retry, unless `retry` is false because the file is gone.
//
// Pure: HTML in, no DOM. core/mediaCover.js lays the card over a live element.

import { esc } from "./text.js";
import { ICON_IMAGE } from "./icons.js";
import { isTransientTransportError } from "./transientRead.js";

export const LOADING = Object.freeze({ phase: "loading" });
export const WAITING = Object.freeze({ phase: "waiting" });
export const NOT_LOADED = Object.freeze({ phase: "failed", reason: "Could not be loaded" });

/** A file that fails for a reason asking again would not change. */
export const failedMedia = (reason) => Object.freeze({ phase: "failed", reason, retry: false });

const GONE = failedMedia("This file no longer exists");

const UNDECODABLE = Object.freeze({
  image: Object.freeze({ phase: "failed", reason: "This picture can’t be opened" }),
  video: Object.freeze({ phase: "failed", reason: "This video can’t be played here" }),
  document: failedMedia("This file can’t be previewed"),
});

/** The bytes came and the browser could not read them as what they claim. */
export const undecodableMedia = (kind) => UNDECODABLE[kind] || UNDECODABLE.image;

/** How the bridge names a file that is not there to be asked for again. */
const FILE_IS_GONE = /not an attachment on this (?:conversation|task)|no such file/i;

/** What a fetch that failed says about its picture. The failure itself is the
 *  only thing read: never whether a connection is up. */
export function mediaFailure(error) {
  if (isTransientTransportError(error)) return WAITING;
  return FILE_IS_GONE.test(error?.message || String(error || "")) ? GONE : NOT_LOADED;
}

const WORDS = {
  loading: () => "Loading…",
  waiting: () => "Waiting for your computer",
  failed: ({ reason }) => reason,
};

const retryHtml = (name) =>
  `<button type="button" class="media-card-retry" aria-label="Retry ${esc(name)}">Retry</button>`;

const offersRetry = ({ phase, retry }) => phase === "failed" && retry !== false;

/**
 * The card. `state` is one of the phases above, `size` is already formatted
 * and may be empty. `tag` fits the card into its surroundings (a `figcaption`,
 * or a `span` inside a paragraph), and `classes` adds the names a surface finds
 * its own parts by. `icon` is the mark of what is missing, a picture's by default.
 */
export function mediaCardHtml(state, { name, size = "", tag = "div", classes = {}, icon = ICON_IMAGE }) {
  const also = (part) => (classes[part] ? ` ${classes[part]}` : "");
  const sizeHtml = size ? `<span class="media-card-size${also("size")}">${esc(size)}</span>` : "";
  return `<${tag} class="media-card" data-media-phase="${state.phase}">
    <span class="media-card-icon" aria-hidden="true">${icon}</span>
    <span class="media-card-name${also("name")}" title="${esc(name)}">${esc(name)}</span>
    <span class="media-card-note">${sizeHtml}<span class="media-card-state">${esc(WORDS[state.phase](state))}</span></span>
    ${offersRetry(state) ? retryHtml(name) : ""}
  </${tag}>`;
}
