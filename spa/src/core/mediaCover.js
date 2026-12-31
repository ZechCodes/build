// The placeholder card over a live <img> or <video>, for the surfaces that
// make the element themselves: the full-screen viewer, Files, reviews and
// Markdown. The card is the element's next sibling, and the stylesheet hides an
// element that has one, so nothing is added to the element's own attributes.

import { mediaCardHtml, LOADING, undecodableMedia } from "./mediaPlaceholder.js";
import { paintKeepingPlaceAround } from "./paintKeepingPlace.js";

export const mediaKindOf = (element) => (element.tagName === "VIDEO" ? "video" : "image");

/** The card as an element, with its Retry (if it offers one) wired. */
export function mediaCardElement(doc, state, { onRetry, ...card }) {
  const template = doc.createElement("template");
  // mediaCardHtml escapes the name, the size and the reason.
  template.innerHTML = mediaCardHtml(state, card);
  const element = template.content.firstElementChild;
  const retry = element.querySelector(".media-card-retry");
  if (retry) {
    retry.onclick = (event) => {
      // A picture can sit inside a link, which this press is not following.
      event.preventDefault();
      event.stopPropagation();
      onRetry();
    };
  }
  return element;
}

/** Keep focus in the preview when a card replaces the focused control. */
export function focusMediaCard(card) {
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
}

const cardAfter = (element) => {
  const next = element.nextElementSibling;
  return next?.classList.contains("media-card") ? next : null;
};

const canHoldBrokenPicture = (element) => ["IMG", "VIDEO"].includes(element?.tagName);

/**
 * Keep `element` from ever showing the browser's own broken-picture box. Call
 * it before the element is given its source. `loading` shows the card until the
 * picture is here; leave it out where the bytes are already held, so that a
 * cached picture appears without one. `onRetry` runs from the failed card,
 * once the loading card is back. `failure` is what an element that could not
 * show its source says, by default that its bytes are not a picture.
 */
export function coverMedia(element, { loading = false, onRetry, onFailure, failure = undecodableMedia(mediaKindOf(element)), ...card }) {
  if (!canHoldBrokenPicture(element)) return;
  const retry = () => {
    show(LOADING);
    // The pressed button went with its card, so the reader stands on the next.
    focusMediaCard(cardAfter(element));
    onRetry();
  };
  const show = (state) => paintKeepingPlaceAround(element, () => {
    cardAfter(element)?.remove();
    if (state) element.after(mediaCardElement(element.ownerDocument, state, { ...card, onRetry: retry }));
  });
  const fail = () => {
    if (!element.isConnected) return;
    show(failure);
    onFailure?.(cardAfter(element));
  };
  const reveal = () => {
    if (cardAfter(element)) show(null);
  };
  element.addEventListener(mediaKindOf(element) === "video" ? "loadedmetadata" : "load", reveal);
  element.addEventListener("error", () => {
    if (element.hasAttribute("src")) fail();
  });
  if (loading) show(LOADING);
  return { fail, reveal };
}
