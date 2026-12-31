// Handing bytes the page holds to the browser as a named download.

import { createMediaUrl } from "./mediaBlob.js";

/** How long a saved file's object URL outlives the press. Mobile browsers need
 *  the time to hand it to their download UI. */
const URL_HELD_MS = 60_000;

/** Save a media body's bytes as `fileName`. */
export function saveMediaBody(body, fileName) {
  const held = createMediaUrl(body);
  const link = document.createElement("a");
  link.href = held.url;
  link.download = fileName;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(held.revoke, URL_HELD_MS);
  }
}
