// Saving a file the page holds the bytes of: a posted attachment, from its
// chip or from the lightbox, and a file from the Files viewer (#353).

import { bytesOfBase64 } from "./bodyPages.js";
import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { streamDownload } from "./streamDownload.js";
import { createMediaUrl } from "./mediaBlob.js";
import { notifyError } from "./notify.js";

/** How long a saved file's object URL outlives the press. Mobile browsers need
 *  the time to hand it to their download UI. */
const URL_HELD_MS = 60_000;

/** What could make a name read as something it is not: control characters, and
 *  the marks that reverse the direction of text. */
const UNSAFE_IN_NAME = /[\p{Cc}\p{Bidi_Control}]/gu;

/** The name an attachment is saved under: its own last segment, never a path. */
export function safeDownloadName(name) {
  const base = String(name || "").split(/[\\/]/).at(-1).replace(UNSAFE_IN_NAME, "").trim();
  return /^\.*$/.test(base) ? "attachment" : base;
}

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

function matchesVersion(page, first) {
  if (!page.legacyRange && (typeof page.version !== "string" || !page.version)) return false;
  return page.version === first.version && page.legacyRange === first.legacy;
}

/** Each pull bypasses thumbnail and page caches. Only contiguous ranges of
 * the selected attachment may reach the browser's download manager. */
export function downloadAttachment({ load, active }, { path, name, size }) {
  let first;
  return streamDownload(safeDownloadName(name), size, async (offset) => {
    if (!active()) throw new Error("The attachment is no longer available.");
    const page = await load(path, { downloadOffset: offset });
    if (!active()) throw new Error("The attachment is no longer available.");
    if (!offset) first = { version: page.version, mime: page.mime, legacy: page.legacyRange };
    if (!matchesVersion(page, first) ||
        page.path !== path || page.size !== size || (page.offset ?? 0) !== offset || page.mime !== first.mime) {
      throw new Error("The attachment changed. Try downloading it again.");
    }
    return bytesOfBase64(page.content_b64);
  });
}

// Kept outside the wiring: a conversation wires its tiles again on every
// repaint, and a file still on its way must not be asked for twice.
const downloading = new WeakSet();

function markBusy(button, busy) {
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

/** Chromium leaves a chip that is partly in view where it is when it takes
 *  focus, so the keyboard would stand on one whose end is cut off. A press
 *  focuses too, and must not move the chip out from under itself. */
export function revealForKeyboard({ currentTarget: chip }) {
  if (chip.matches(":focus-visible")) chip.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

async function saveChip(options, { path, name, size }) {
  if (size > ATTACHMENT_BODY_MAX_BYTES) return downloadAttachment(options, { path, name, size });
  const attachment = await options.read(path);
  if (!options.active()) return;
  if (!attachment) throw new Error("The file is not available.");
  saveMediaBody(attachment.body, safeDownloadName(name));
}

/**
 * Make a file's chip save it in one press. `read(path)` answers `{ body }`, or
 * nothing for a file that was refused. `active()` is false once the
 * conversation was let go, and then nothing is saved or reported.
 */
export function wireDownloadChip(chip, options) {
  markBusy(chip, downloading.has(chip));
  chip.onfocus = revealForKeyboard;
  chip.onclick = async () => {
    const { attachmentPath: path, attachmentName: name = "attachment" } = chip.dataset;
    if (!path || downloading.has(chip)) return;
    downloading.add(chip);
    markBusy(chip, true);
    try {
      const size = Number(chip.dataset.attachmentSize);
      await saveChip(options, { path, name, size });
    } catch (error) {
      if (options.active()) notifyError(`Could not download ${name}`, error?.message || String(error));
    } finally {
      downloading.delete(chip);
      markBusy(chip, false);
    }
  };
}

const NO_DOWNLOAD = Object.freeze({ showing() {}, landed() {}, landedPart() {}, refused() {} });

/**
 * The preview's Download, which follows whatever the preview is showing. A
 * press before the bytes are here is kept and answered when they land, unless
 * the reader has moved on by then; one after a failed load calls `reload`.
 * Answers what the preview tells it: `showing(item)`, then `landed(body)`,
 * `landedPart(readWhole)` when only the start of the file was read, or
 * `refused()`. A press on a part reads the whole file, once.
 * A preview without the button gets one that does nothing.
 */
export function wirePreviewDownload(button, reload) {
  if (!button) return NO_DOWNLOAD;
  let fileName;
  let body;
  let failed;
  let wanted;
  let readWhole;
  let stream;
  const want = (value) => {
    wanted = value;
    markBusy(button, value);
  };
  button.onclick = () => {
    if (body) {
      saveMediaBody(body, fileName);
      return;
    }
    if (failed) reload();
    if (readWhole && !wanted) void fetchWhole();
    want(true);
  };
  const landed = (landedBody) => {
    body = landedBody;
    if (!wanted) return;
    want(false);
    saveMediaBody(body, fileName);
  };
  const fetchWhole = async () => {
    const reading = readWhole;
    try {
      const whole = await reading();
      if (reading !== readWhole) return;
      if (stream) want(false); // Already saved, no body to keep.
      else landed(whole);
    } catch (error) {
      if (reading !== readWhole) return;
      want(false);
      notifyError(`Could not download ${fileName}`, error?.message || String(error));
    }
  };
  return {
    showing(item) {
      stream = item.download;
      fileName = safeDownloadName(item.name);
      body = null;
      failed = false;
      readWhole = null;
      want(false);
      button.setAttribute("aria-label", `Download ${item.name || "attachment"}`);
    },
    landed,
    landedPart(read) {
      readWhole = stream || read;
      if (wanted) void fetchWhole();
    },
    refused() {
      failed = true;
      want(false);
    },
  };
}
