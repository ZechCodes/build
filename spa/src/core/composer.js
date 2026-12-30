// The box you talk to an agent from.
//
// A conversation about code is mostly words, but the moments that need help are
// the ones words are worst at: a screenshot of the misaligned button, the
// stack trace that is four hundred lines long, the mock somebody sent you. So
// the composer takes files — picked, pasted, or dropped — and a paste too big
// to read becomes one instead of burying the box it was pasted into.
//
// The bytes go up BEFORE the message does, so a send is
// always just a message naming files that already exist. That is what lets a
// failed upload sit on its own chip instead of failing the whole send, and what
// lets the tray survive the timeline repainting under it: the tray's state is
// the view's draft, not the DOM's.

import { esc } from "./text.js";
import { revealForKeyboard } from "./attachmentDownload.js";
import { discardUploadRetry } from "./fileTransfer.js";
import { MAX_UPLOAD_BYTES } from "./fileUploadsModel.js";
import {
  ICON_FILE,
  ICON_FILE_ARCHIVE,
  ICON_FILE_AUDIO,
  ICON_FILE_CODE,
  ICON_FILE_IMAGE,
  ICON_FILE_SPREADSHEET,
  ICON_FILE_TEXT,
  ICON_FILE_VIDEO,
  ICON_SECRET,
  ICON_MIC,
  ICON_PAPERCLIP,
  ICON_SEND,
  ICON_SQUARE,
} from "./icons.js";
import { menuButtonMarkup, mountMenuIfChanged } from "./splitButton.js";
import { setMotionRowHtml } from "./motion.js";
import { undecodableMedia } from "./mediaPlaceholder.js";
import { openAttachmentPopover, openAttachmentPreview, opensPreview } from "./composerAttachmentPopover.js";
import { composerExpansionOf } from "./composerExpansion.js";
import { mountComposerSettings } from "./composerSettings.js";
import { wireComposerTips } from "./composerTip.js";
import { applyFieldTraits, fieldTraits } from "./fieldTraits.js";
import { attachSecretAgainLabel, failedAttachmentProblem, isSecretPlaceholder } from "./secretPlaceholder.js";

export const ATTACHMENT_MAX_BYTES = MAX_UPLOAD_BYTES;
const INLINE_ATTACHMENT_BYTES = 5 * 1024 ** 2;

/// Past this many characters a paste stops being text you are writing and
/// starts being a document you are handing over — a log, a trace, a file's
/// contents. Below it, the browser's own paste is exactly right.
export const LARGE_PASTE_CHARS = 1200;

/// How many files one message may carry (the bridge enforces the same).
export const ATTACHMENTS_PER_MESSAGE_MAX = 10;

export function formatAttachmentSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1000) return `${Math.round(size)} B`;
  if (size < 1000 * 1000) return `${Math.round(size / 1000)} KB`;
  return `${(size / (1000 * 1000)).toFixed(1)} MB`;
}

export function isImageAttachment(mime) {
  return String(mime || "").startsWith("image/");
}

function mergeClipboardItemFiles(fileList, items) {
  const files = [...(fileList ?? [])];
  // Some sources only expose items. For an array-backed clipboard that
  // supplies both lists, pair shared File references one occurrence at a time.
  const unmatched = files.slice();
  for (const item of items ?? []) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile?.();
    if (!file) continue;
    const index = unmatched.indexOf(file);
    if (index === -1) files.push(file);
    else unmatched.splice(index, 1);
  }
  return files;
}

/// Files win over accompanying text, which can just be the copied filename.
export function pasteIntent(clipboardData) {
  if (!clipboardData) return { files: [], asFile: null };
  const fileList = clipboardData.files;
  // DataTransfer.files is the file projection of the same ordered items.
  // Chromium may assign a different lastModified to the bitmap wrapper from
  // getAsFile(), so use the browser's FileList directly when available.
  const files = fileList?.length && typeof FileList !== "undefined" && fileList instanceof FileList
    ? [...fileList]
    : mergeClipboardItemFiles(fileList, clipboardData.items);
  if (files.length) return { files, asFile: null };
  const text = clipboardData.getData?.("text/plain") ?? "";
  return { files: [], asFile: text.length > LARGE_PASTE_CHARS ? text : null };
}

/// A pasted wall of text, named so the reviewer can tell two of them apart.
export function largePasteFile(text, ordinal) {
  return new File([text], `pasted-text-${ordinal}.txt`, { type: "text/plain" });
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error(`could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/// The base64 payload of a `data:` URL — what the bridge wants, without a
/// second pass over the bytes.
export function base64OfDataUrl(dataUrl) {
  const comma = String(dataUrl || "").indexOf(",");
  return comma === -1 ? "" : dataUrl.slice(comma + 1);
}

export const readAsBase64 = (file) => readAsDataUrl(file).then(base64OfDataUrl);

// ---- markup ---------------------------------------------------------------

const percent = (entry) => Math.floor(100 * entry.transfer.received / entry.size);
const CHIP_NOTES = {
  uploading(entry) {
    if (!entry.transfer) return "Attaching…";
    if (entry.transfer.waiting) return `Reconnecting… · ${percent(entry)}%`;
    return `${percent(entry)}% · ${formatAttachmentSize(entry.transfer.received)} of ${formatAttachmentSize(entry.size)}`;
  },
  failed: (entry) => entry.error || "Could not attach",
  ready: (entry) => formatAttachmentSize(entry.size),
};

/// What a file's tile has to say beyond its picture: its size, or where its
/// upload stands.
export const attachmentNote = (entry) => (CHIP_NOTES[entry.status] || CHIP_NOTES.ready)(entry);

/// Drafted pictures whose bytes the browser could not read. Their tiles wear a
/// picture's glyph, and the preview they open is the placeholder card.
const undecodable = new WeakSet();

const thumbnailHtml = (entry) => (isImageAttachment(entry.mime) && entry.dataUrl && !undecodable.has(entry)
  ? `<img class="composer-chip-thumb" src="${esc(entry.dataUrl)}" alt="">`
  : attachmentGlyphHtml(entry.name, entry.mime, "composer-chip-glyph"));

const tileNote = (entry) => (undecodable.has(entry)
  ? `${attachmentNote(entry)}, ${undecodableMedia("image").reason}` : attachmentNote(entry));

/// A file as one small tile, so ten still fit in one row. A press previews a
/// picture, and its Remove is in the preview. Any other file keeps its name and
/// actions in the popover it opens (core/composerAttachmentPopover.js).
const chipHtml = (entry, index) => {
  if (isSecretPlaceholder(entry)) return secretPlaceholderHtml(entry, index);
  const direct = opensPreview(entry);
  const label = `${direct ? "Preview " : ""}${entry.name}, ${tileNote(entry)}`;
  const progress = entry.transfer ? `<span class="composer-upload-percent">${percent(entry)}%</span>` : "";
  return `<button type="button" class="composer-chip ${esc(entry.status)}" data-index="${index}" data-composer-tip="${esc(entry.name)}"
    aria-haspopup="dialog"${direct ? "" : ' aria-expanded="false"'} aria-label="${esc(label)}">${thumbnailHtml(entry)}${progress}</button>`;
};

const secretPlaceholderHtml = (entry, index) => {
  const label = esc(attachSecretAgainLabel(entry.name));
  return `<button type="button" class="composer-chip secret-chip ${esc(entry.status)}" data-index="${index}"
    aria-haspopup="dialog" aria-expanded="false" aria-label="${label}"><span class="secret-chip-icon" aria-hidden="true">${ICON_SECRET}</span>
    <span class="secret-chip-label">${label}</span></button>`;
};

/// The extension a name ends in, lower-case, or "" for none.
export function extensionOf(name) {
  const dot = String(name || "").lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/// The three or four characters that say what a file is when there is no
/// thumbnail to show — its extension, or a generic mark.
function extensionLabel(name) {
  const extension = extensionOf(name);
  return extension && extension.length <= 4 ? extension.toUpperCase() : "FILE";
}

const CODE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "rs", "go", "java", "kt", "swift", "c", "h", "cc", "cpp",
  "hpp", "cs", "php", "sh", "bash", "zsh", "fish", "ps1", "sql", "html", "htm", "css", "scss", "less", "vue",
  "svelte", "lua", "pl", "r", "scala", "ex", "exs", "erl", "hs", "ml", "clj", "dart", "zig", "nim", "toml",
  "yaml", "yml", "json", "jsonl", "xml", "ini", "cfg", "conf", "env", "dockerfile", "makefile", "nix", "tf",
]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "jar", "whl"]);
const SHEET_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx", "ods", "numbers"]);
const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "rst", "log", "pdf", "doc", "docx", "rtf", "odt", "tex"]);

/// The kinds a file can be read as, in the order they are tried: a type the
/// browser is sure of first, then the name, because a bridge or a browser
/// often only knows `application/octet-stream`.
const KIND_RULES = [
  ["image", (type) => type.startsWith("image/")],
  ["video", (type) => type.startsWith("video/")],
  ["audio", (type) => type.startsWith("audio/")],
  ["archive", (type, extension) => ARCHIVE_EXTENSIONS.has(extension) || /zip|tar|compressed|archive/.test(type)],
  ["sheet", (type, extension) => SHEET_EXTENSIONS.has(extension) || /spreadsheet|csv|excel/.test(type)],
  ["code", (type, extension) => CODE_EXTENSIONS.has(extension) || /json|xml|javascript|yaml/.test(type)],
  ["text", (type, extension) => TEXT_EXTENSIONS.has(extension) || type.startsWith("text/") || type === "application/pdf"],
];

/// What kind of thing a file is, from its type and its name: one of image,
/// video, audio, archive, sheet, code, text, or file.
export function attachmentKind(name, mime) {
  const type = String(mime || "").toLowerCase();
  const extension = extensionOf(name);
  const match = KIND_RULES.find(([, fits]) => fits(type, extension));
  return match ? match[0] : "file";
}

const KIND_ICON = {
  image: ICON_FILE_IMAGE,
  video: ICON_FILE_VIDEO,
  audio: ICON_FILE_AUDIO,
  archive: ICON_FILE_ARCHIVE,
  sheet: ICON_FILE_SPREADSHEET,
  code: ICON_FILE_CODE,
  text: ICON_FILE_TEXT,
  file: ICON_FILE,
};

/// The tile that stands for a file with no thumbnail: an icon for its kind,
/// with its extension on the tile so `.ts` and `.py` do not wear the same face.
/// Shared by the composer's tray and the conversation's sent files, so a file
/// looks the same before and after it is sent.
export function attachmentGlyphHtml(name, mime, className = "attachment-glyph") {
  const kind = attachmentKind(name, mime);
  const tag = extensionLabel(name);
  return `<span class="${esc(className)} attachment-glyph" data-kind="${esc(kind)}" aria-hidden="true">${KIND_ICON[kind]}${
    tag === "FILE" ? "" : `<span class="attachment-glyph-tag">${esc(tag)}</span>`
  }</span>`;
}

/// Ids for the parts a caller never names itself, derived from the input's own
/// id so two composers on one page cannot collide.
export const composerPartIds = (inputId) => ({
  tray: `${inputId}tray`,
  attach: `${inputId}attach`,
  file: `${inputId}file`,
  sendControl: `${inputId}sendcontrol`,
  modelMenu: `${inputId}model`,
  context: `${inputId}context`,
  mic: `${inputId}mic`,
  voice: `${inputId}voice`,
  voiceStatus: `${inputId}voicestatus`,
});

const attachmentMenuOptions = (secretAttachable, projectOnly) => [
  { id: "files", label: "Files or images", description: "Choose a file or image from this device" },
  ...(secretAttachable
    ? [{ id: "secret", label: "Secret", description: projectOnly ? "Seal a value for this project" : "Seal a value for an agent or project" }]
    : []),
];

const attachmentMenuMarkup = (secretAttachable, projectOnly) =>
  menuButtonMarkup("Attach", attachmentMenuOptions(secretAttachable, projectOnly), {
    title: "Attach",
    iconHtml: ICON_PAPERCLIP,
  });

const composerAttachmentControls = (parts, attachable, secretAttachable) => {
  if (!attachable) return "";
  return `<input type="file" id="${esc(parts.file)}" class="composer-file" multiple hidden>
       <div class="composer-attach" id="${esc(parts.attach)}">${attachmentMenuMarkup(secretAttachable)}</div>`;
};

/// The right-hand action is an arrow while there is something to send. When a
/// turn is active and the draft is empty, the same stable button becomes Stop.
export function sendControlHtml({ sendId, canInterrupt = false, hasDraft = false }) {
  const stopping = canInterrupt && !hasDraft;
  const label = stopping ? "Stop agent" : "Send message";
  return `<button type="button" class="btn primary composer-send" id="${esc(sendId)}" data-action="${stopping ? "stop-agent" : "send"}" aria-label="${label}" title="${label}">${stopping ? ICON_SQUARE : ICON_SEND}</button>`;
}

/// Paint the one primary button as `core/composerAction.js` decided. The button
/// itself is never replaced: swapping it beside the box being typed in is churn
/// a phone's keyboard is sensitive to (#138). The stylesheet eases in the icon
/// of a `data-swapped` button only, so nothing moves on the first paint.
export function paintPrimaryButton(send, { action, label, disabled }) {
  if (send.dataset.action !== action) {
    if (send.dataset.action || action !== "send") {
      send.dataset.swapped = "";
      send.innerHTML = action === "send" ? ICON_SEND : ICON_SQUARE;
    }
    send.dataset.action = action;
  }
  if (send.disabled !== disabled) send.disabled = disabled;
  if (send.title === label) return;
  send.title = label;
  send.setAttribute("aria-label", label);
}

/// Hidden until `core/composerVoice.js` knows the recipient can listen.
export const voiceControlHtml = (parts) =>
  `<button type="button" class="composer-mic" id="${esc(parts.mic)}" hidden>${ICON_MIC}</button>`;

export const voicePanelHtml = (parts, label = "Voice message") => `<div class="composer-voice" id="${esc(parts.voice)}" role="group" aria-label="${esc(label)}" tabindex="-1" hidden></div>
    <span class="sr-only" id="${esc(parts.voiceStatus)}" role="status"></span>`;

/// The field and its controls, also used by the task comment forms. One line
/// at rest; `core/composerExpansion.js` opens it, and the stylesheet
/// (styles/composer.css) lays the same nodes out either way.
export function composerControlHtml({
  inputId, placeholder, value, readOnly, attachable, secretAttachable,
  glassy, left, beforeAttach, right, voice,
}) {
  const parts = composerPartIds(inputId);
  const classes = ["composer", "composer-row", attachable && "attachable", glassy && "composer-glass"];
  return `<div class="${classes.filter(Boolean).join(" ")}">
    <textarea id="${esc(inputId)}" rows="1" ${fieldTraits("prose")} placeholder="${esc(placeholder)}"${readOnly ? " readonly" : ""}>${esc(value)}</textarea>
    ${voice ? voicePanelHtml(parts) : ""}
    <div class="composer-bar">
      ${left ? `<div class="composer-lead">${left}</div>` : ""}
      <div class="composer-actions">
        ${beforeAttach ?? ""}
        ${composerAttachmentControls(parts, attachable, secretAttachable)}
        ${voice ? voiceControlHtml(parts) : ""}
        ${right ?? ""}
      </div>
    </div>
    ${attachable ? '<div class="composer-dropmask" aria-hidden="true"><span>Drop to attach</span></div>' : ""}
  </div>`;
}

/// What goes with the message, in one row that scrolls sideways above the box:
/// the files first, then what the writer is looking at.
export function composerPreviewsHtml(inputId, { attachable = true, context = false } = {}) {
  const parts = composerPartIds(inputId);
  return `<div class="composer-previews">
      ${attachable ? `<div class="composer-tray" id="${esc(parts.tray)}" hidden></div>` : ""}
      ${context ? `<div class="composer-context" id="${esc(parts.context)}" hidden></div>` : ""}
    </div>`;
}

/// The composer's markup. `attachable` adds the paperclip and the tray; a
/// surface with no upload path renders the plain box. `modelMenu` opens the
/// slot for the model settings, first among the controls
/// (`mountComposerModelMenu` fills it), and keeps the room on the row's left
/// that the agent's runtime reads out over; the runtime itself is placed by the
/// caller outside the box (#138).
/// `canInterrupt` is what the send control is showing right now — a poll moves
/// it in place rather than rebuilding the box around it.
export function composerHtml({
  inputId,
  sendId,
  hintId,
  placeholder,
  attachable = false,
  secretAttachable = false,
  canInterrupt = false,
  modelMenu = false,
  voice = false,
  glassy,
}) {
  const parts = composerPartIds(inputId);
  const runtimeRoom = modelMenu ? '<span class="composer-runtime-room" aria-hidden="true"></span>' : "";
  const model = modelMenu ? `<div class="composer-model" id="${esc(parts.modelMenu)}"></div>` : "";
  const send = `<div class="composer-send-control" id="${esc(parts.sendControl)}">${sendControlHtml({ sendId, canInterrupt })}</div>`;
  return `<div class="thread-composer">
    ${composerPreviewsHtml(inputId, { attachable, context: true })}
    <span class="hint" id="${esc(hintId)}" role="status"></span>
    ${composerControlHtml({ inputId, placeholder, attachable, secretAttachable, glassy, voice, left: runtimeRoom, beforeAttach: model, right: send })}
  </div>`;
}

// ---- the model settings ---------------------------------------------------

/// Wire the model button on the composer's left: what the NEXT turn will run
/// on. `onChoose(next)` gets the whole reconciled choice — the caller decides
/// where it goes, which is the bridge for an agent that exists and a draft for
/// one the first send will create. `onOpen()` hears the settings open, once
/// they stand. `set(catalog, provider, choice)` paints it.
export function mountComposerModelMenu(root, { ids, onChoose, onOpen }) {
  const slot = root.querySelector(`#${composerPartIds(ids.input).modelMenu}`);
  if (!slot) return null;
  const input = root.querySelector(`#${ids.input}`);
  const hold = () => composerExpansionOf(input)?.hold() || (() => {});
  return { ready: Promise.resolve(), ...mountComposerSettings(slot, { onChoose, onOpen, hold }) };
}

// ---- the tray -------------------------------------------------------------

async function startUpload(entry, upload) {
  if (entry.size <= INLINE_ATTACHMENT_BYTES) {
    const dataUrl = await readAsDataUrl(entry.file);
    if (isImageAttachment(entry.mime)) entry.dataUrl = dataUrl;
    return upload(entry.file, base64OfDataUrl(dataUrl));
  }
  const transfer = { controller: new AbortController(), received: 0 };
  entry.transfer = transfer;
  return upload(entry.file, undefined, {
    signal: transfer.controller.signal,
    retryHandle: entry.retryHandle ??= {},
    onWaiting(waiting) {
      transfer.waiting = waiting;
      transfer.paint?.();
    },
    onProgress(received) {
      transfer.received = received;
      transfer.paint?.();
    },
  });
}

const mountedFileDrops = new WeakMap();

export const isFileDrag = (transfer) =>
  Boolean(transfer?.files?.length) || Array.from(transfer?.types || []).includes("Files");

function visibleFileDrop(node) {
  const target = mountedFileDrops.get(node)?.target;
  const element = target?.element;
  if (!element?.isConnected || element.closest("[hidden], [inert]")) return null;
  if (element.checkVisibility?.({ visibilityProperty: true }) === false) return null;
  return target;
}

/** The mounted file drop target beneath a panel or other scoped container. */
export function fileDropTargetWithin(root) {
  if (!root) return null;
  const direct = visibleFileDrop(root);
  if (direct) return direct;
  for (const element of root.querySelectorAll(".composer")) {
    const target = visibleFileDrop(element);
    if (target) return target;
  }
  return null;
}

/** The mounted composer that already handles drops bubbling from this node. */
export function fileDropTargetAt(node) {
  for (let element = node; element; element = element.parentElement) {
    const target = visibleFileDrop(element);
    if (target) return target;
  }
  return null;
}

function fileDropRefusal(input, accepting) {
  if (input.closest('[data-project-archive-state="archived"]')) return "Restore this project to attach files.";
  if (input.matches(":disabled, [readonly]")) return "This composer is read-only. Files cannot be attached here.";
  return accepting() ? "" : "This composer is temporarily unable to accept attachments.";
}

function mountComposerFileDrop(root, element, input, { accepting, addFiles, onError }) {
  mountedFileDrops.get(root)?.dispose();
  const listeners = new root.ownerDocument.defaultView.AbortController();
  const options = { signal: listeners.signal };
  const setHighlight = (active) => element.classList.toggle("is-dropping", active && !fileDropRefusal(input, accepting));
  const drop = (files) => {
    setHighlight(false);
    if (!files?.length) return;
    const refusal = fileDropRefusal(input, accepting);
    if (refusal) onError(refusal);
    else if (addFiles(files)) input.focus({ preventScroll: true });
  };
  const showDrop = (event) => {
    if (!isFileDrag(event.dataTransfer)) return;
    // Cancel both events so the browser hands us the file on drop.
    event.preventDefault();
    setHighlight(true);
  };
  root.addEventListener("dragenter", showDrop, options);
  root.addEventListener("dragover", showDrop, options);
  root.addEventListener("dragleave", (event) => {
    // Moving between children fires dragleave as well.
    if (event.relatedTarget && root.contains(event.relatedTarget)) return;
    setHighlight(false);
  }, options);
  root.addEventListener("drop", (event) => {
    if (!isFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    drop(event.dataTransfer.files);
  }, options);

  const dispose = () => {
    listeners.abort();
    if (mountedFileDrops.get(root) !== binding) return;
    setHighlight(false);
    mountedFileDrops.delete(root);
    mountedFileDrops.delete(element);
  };
  const binding = { target: { element, setHighlight, drop }, dispose };
  mountedFileDrops.set(root, binding);
  mountedFileDrops.set(element, binding);
  return dispose;
}

/// Wire the attachment half of a composer: the paperclip, paste, and drop.
///
/// `upload(file, contentBase64, transfer)` receives either inline bytes or
/// chunk progress and cancellation for a large file. It resolves to the bridge's attachment descriptor
/// (`{name, path, mime, size}`) — the thing a send names. `readAttachments` /
/// `writeAttachments` are the view's draft: without them the tray is emptied by
/// the next repaint, which on a polling surface is about a second away.
///
/// `accepting()` says whether paste and drop take files right now. A paused
/// composer still takes plain paste and explains refused file drops.
///
/// Returns a controller: `attachments()` for ready descriptors, `busy()` for
/// an upload in flight, `hasFailed()` for a chip the reader must remove before
/// sending, and `clear()` for after a send lands.
// eslint-disable-next-line complexity -- ratchet: mountComposerAttachments is at 15, cap 10 — reduce it, then drop this line
export function mountComposerAttachments(root, {
  ids,
  upload,
  onError = () => {},
  onChange = () => {},
  readAttachments = null,
  writeAttachments = null,
  accepting = () => true,
  secretAttachable = false,
  projectOnlySecrets = false,
  onSecret = () => {},
  extraChipsHtml = () => "",
  wireExtraChips = () => {},
  hasExtra = () => false,
}) {
  const parts = composerPartIds(ids.input);
  const composer = root.querySelector(".composer");
  const tray = root.querySelector(`#${parts.tray}`);
  const input = root.querySelector(`#${ids.input}`);
  const picker = root.querySelector(`#${parts.file}`);
  const attach = root.querySelector(`#${parts.attach}`);
  if (!composer || !tray || !input) return null;

  // The entries are the draft: the same array objects survive a repaint, which
  // is what lets an upload started before it settle into the tray after.
  let entries = (readAttachments && readAttachments()) || [];
  const persist = (options) => {
    if (writeAttachments) writeAttachments(entries, options);
  };

  let popover = null;
  let viewing = null; // the open preview, and the entry it shows
  const discard = (entry) => {
    entry.transfer?.controller.abort();
    discardUploadRetry(entry.retryHandle);
  };
  const remove = (entry) => {
    discard(entry);
    entries = entries.filter((other) => other !== entry);
    persist();
    render();
  };
  const removeByHand = (entry) => {
    remove(entry);
    input.focus({ preventScroll: true });
  };
  const tileOf = (entry) => tray.querySelector(`:scope > .composer-chip[data-index="${entries.indexOf(entry)}"]`);
  const holdOpen = () => composerExpansionOf(input)?.hold() || (() => {});
  // A preview can outlast the tray it was opened from, or see it locked. The
  // draft is then no longer this tray's to change.
  const removeViewed = (entry) => {
    const tile = tileOf(entry);
    if (tile?.isConnected && !tile.disabled) removeByHand(entry);
  };
  const preview = (entry) => {
    const release = holdOpen();
    const { close } = openAttachmentPreview(() => tileOf(entry), entry, {
      onRemove: () => removeViewed(entry),
      onClose: () => { viewing = null; release(); },
    });
    viewing = { entry, close };
  };
  const showEntry = (tile, entry) => {
    if (opensPreview(entry)) {
      preview(entry);
      return;
    }
    const release = holdOpen();
    popover = openAttachmentPopover(tile, entry, {
      onPreview: () => preview(entry),
      onRemove: () => removeByHand(entry),
      onRetry: () => send(entry),
      onClose: () => { popover = null; release(); },
    });
  };

  const render = () => {
    popover?.close();
    if (viewing && !entries.includes(viewing.entry)) viewing.close();
    setMotionRowHtml(tray, `${entries.map(chipHtml).join("")}${extraChipsHtml()}`);
    tray.querySelectorAll(":scope > .composer-chip[data-index]").forEach((tile) => {
      const entry = entries[Number(tile.dataset.index)];
      tile.onfocus = revealForKeyboard;
      tile.onclick = () => (popover ? popover.close(true) : showEntry(tile, entry));
      const thumbnail = tile.querySelector(".composer-chip-thumb");
      if (thumbnail) thumbnail.onerror = () => { undecodable.add(entry); render(); };
    });
    wireExtraChips(tray);
    onChange();
  };
  wireComposerTips(tray);

  // Draft copies share one live transfer. Update only the tile and its open
  // popover, never the draft cache or the focused controls on every chunk.
  const paintProgress = (entry) => {
    const tile = tileOf(entry);
    const progress = tile?.querySelector(".composer-upload-percent");
    if (!progress) return;
    progress.textContent = `${percent(entry)}%`;
    tile.setAttribute("aria-label", `${entry.name}, ${attachmentNote(entry)}`);
    if (tile.getAttribute("aria-expanded") !== "true") return;
    popover.element.querySelector(".composer-file-note").textContent = attachmentNote(entry);
    popover.element.querySelector("progress").value = entry.transfer.received;
  };
  const settle = (entry, promise) => {
    const transfer = entry.transfer;
    if (transfer) transfer.paint = () => paintProgress(entry);
    const current = () => entries.includes(entry) && !transfer?.controller.signal.aborted && entry.pending === promise;
    promise.then(
      (descriptor) => {
        if (!current()) return;
        entry.transfer = null;
        entry.status = "ready";
        entry.descriptor = descriptor;
        entry.size = descriptor.size ?? entry.size;
        entry.mime = descriptor.mime || entry.mime;
        persist();
        render();
      },
      (error) => {
        if (!current()) return;
        entry.transfer = null;
        entry.status = "failed";
        entry.error = (error && error.message) || "Could not attach";
        persist();
        render();
        onError(`${entry.name}: ${entry.error}`);
      },
    );
  };

  // An upload started under a previous mount is still running; adopt it so the
  // repainted tray stops showing "Attaching…" when it finishes.
  for (const entry of entries) {
    if (entry.status === "uploading" && entry.pending) settle(entry, entry.pending);
  }

  const send = (entry) => {
    entry.status = "uploading";
    entry.error = "";
    entry.pending = startUpload(entry, upload);
    settle(entry, entry.pending);
    persist();
    render();
  };

  const addFiles = (files) => {
    const room = ATTACHMENTS_PER_MESSAGE_MAX - entries.length;
    const accepted = [...files].filter(Boolean).slice(0, Math.max(0, room));
    let added = false;
    if (accepted.length < [...files].length) {
      onError(`A message carries at most ${ATTACHMENTS_PER_MESSAGE_MAX} files.`);
    }
    for (const file of accepted) {
      if (file.size > ATTACHMENT_MAX_BYTES) {
        onError(`${file.name} exceeds the 1 GiB attachment limit.`);
        continue;
      }
      const entry = {
        name: file.name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        status: "uploading",
        dataUrl: "",
        descriptor: null,
        error: "",
        file,
      };
      entries = [...entries, entry];
      send(entry);
      added = true;
    }
    return added;
  };

  let secretEnabled = secretAttachable === true;
  const paintAttachmentMenu = () => {
    if (!attach) return;
    mountMenuIfChanged(attach, attachmentMenuMarkup(secretEnabled, projectOnlySecrets), {
      onChoose: (action) => {
        if (action === "files") picker?.click();
        if (action === "secret" && secretEnabled) onSecret();
      },
    });
  };

  if (picker) {
    picker.onchange = () => {
      addFiles(picker.files || []);
      // Re-picking the same file must fire change again.
      picker.value = "";
    };
  }
  paintAttachmentMenu();

  input.addEventListener("paste", (event) => {
    if (!accepting()) return;
    const intent = pasteIntent(event.clipboardData);
    if (intent.files.length) {
      event.preventDefault();
      addFiles(intent.files);
      return;
    }
    if (intent.asFile !== null) {
      event.preventDefault();
      const ordinal = entries.filter((entry) => entry.name.startsWith("pasted-text-")).length + 1;
      addFiles([largePasteFile(intent.asFile, ordinal)]);
    }
  });

  const dispose = mountComposerFileDrop(root, composer, input, { accepting, addFiles, onError });

  render();

  return {
    dispose,
    /// Ready descriptors in tray order. A failed or in-flight chip contributes
    /// no descriptor; callers can use `hasFailed()` to block a partial send.
    attachments() {
      return entries.filter((entry) => entry.status === "ready").map((entry) => entry.descriptor);
    },
    busy() {
      return entries.some((entry) => entry.status === "uploading");
    },
    hasFailed() {
      return entries.some((entry) => entry.status === "failed");
    },
    /// What the reader must do about a failed entry before sending, or "".
    failure() {
      const failed = entries.filter((entry) => entry.status === "failed");
      return failed.length ? failedAttachmentProblem(failed) : "";
    },
    /// The reader attached secrets under these names again.
    dropSecretPlaceholders(names) {
      const kept = entries.filter((entry) => !isSecretPlaceholder(entry) || !names.includes(entry.name));
      if (kept.length === entries.length) return;
      entries = kept;
      persist();
    },
    /// Whether the tray holds anything at all — including a chip still going
    /// up, which is what makes an empty-bodied send worth waiting for.
    isEmpty() {
      return entries.length === 0 && !hasExtra();
    },
    clear(options) {
      for (const entry of entries) discard(entry);
      entries = [];
      persist(options);
      render();
    },
    replaceDraft(files) {
      entries = files;
      render();
    },
    addFiles,
    setSecretAttachable(enabled) {
      const next = enabled === true;
      if (next === secretEnabled) return;
      secretEnabled = next;
      paintAttachmentMenu();
    },
    restoreDraft() {
      if (entries.length || !readAttachments) return;
      const saved = readAttachments();
      if (!saved.length) return;
      entries = saved;
      render();
    },
    refresh: render,
  };
}

/** Pressing `send` leaves `field` its focus, so a phone's keyboard stays up and
 *  nothing moves between the press and its click (#369). */
export function keepFieldFocusOnSend(send, field) {
  send.onmousedown = (event) => {
    if (field.ownerDocument.activeElement === field) event.preventDefault();
  };
}

/** The runtime lets a tap through to the room it is drawn over, and a tap there
 *  focuses `field`. The listeners are on the room itself, because iOS gives a
 *  click only to an element that handles it. */
export function focusFieldFromRuntime(root, field) {
  const room = root.querySelector(".composer-runtime-room");
  room?.addEventListener("mousedown", (event) => event.preventDefault());
  room?.addEventListener("click", () => field.focus({ preventScroll: true }));
}

/// Grow the box to the text in it. A one-line reply should not sit in a
/// five-line well, and a paragraph should not be read through a slot.
///
/// The CEILING is the stylesheet's — `max-height` on the textarea — so each
/// surface caps its own box: a full-width page can afford a taller one than the
/// agent rail, where a growing box is taking its room from the conversation it
/// is a reply to. Past the ceiling the box scrolls its own text.
///
/// The box is written only when its height has to change. Collapsing it to
/// measure on every keystroke is two writes on the element being typed into,
/// the kind of churn a phone's keyboard is sensitive to (#138). So the text is
/// measured in a copy of the box instead — same width, same type, off screen —
/// and the box itself hears of it only when the answer moves. The copy sees
/// every edit alike, so text replaced by as much or more that wraps into fewer
/// lines still lets the box shrink.
export function autoGrow(input) {
  const fit = () => {
    const height = measuredHeight(input);
    if (height !== null && input.style.height !== height) input.style.height = height;
  };
  input.addEventListener("input", fit);
  fit();
  return fit;
}

/// What sets where a textarea's text wraps, how tall its lines stand, and the
/// least it stands at.
const MIRRORED_STYLE = [
  "boxSizing", "width", "minHeight", "fontFamily", "fontSize", "fontStyle", "fontWeight", "fontStretch", "fontVariant",
  "fontFeatureSettings", "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textIndent",
  "whiteSpace", "wordBreak", "overflowWrap", "tabSize", "direction",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
];

const mirrors = new WeakMap();

/** A box's copy, hidden and never focused. It carries a box's field traits
 *  like every text field the SPA draws, though no keyboard ever reaches it. */
function newMirror(doc) {
  const mirror = doc.createElement("textarea");
  applyFieldTraits(mirror, "prose");
  mirror.setAttribute("aria-hidden", "true");
  mirror.tabIndex = -1;
  mirror.readOnly = true;
  Object.assign(mirror.style, {
    position: "fixed", top: "0", left: "-10000px", visibility: "hidden", pointerEvents: "none",
    height: "auto", maxHeight: "none", overflow: "hidden", borderStyle: "solid", contain: "layout paint",
  });
  return mirror;
}

/** One copy per document that takes a box's type and text so its height can
 *  be read without touching the box. */
function mirrorFor(doc) {
  let mirror = mirrors.get(doc);
  if (!mirror) {
    mirror = newMirror(doc);
    mirrors.set(doc, mirror);
  }
  if (!mirror.isConnected) doc.body.append(mirror);
  return mirror;
}

/** The height the box's text wants, as the `style.height` that gives it, or
 *  null while the box is not laid out and there is nothing to measure against.
 *  The stylesheet's min- and max-height still bound the box it is written on. */
function measuredHeight(input) {
  const doc = input.ownerDocument;
  const view = doc.defaultView;
  if (!doc.body || !view) return null;
  const style = view.getComputedStyle(input);
  if (style.display === "none" || !style.width || style.width === "auto") return null;
  const mirror = mirrorFor(doc);
  for (const property of MIRRORED_STYLE) {
    if (mirror.style[property] !== style[property]) mirror.style[property] = style[property];
  }
  // Collapsed, the box stands as many rows tall as it asks for; its text can
  // only make it taller.
  if (mirror.rows !== input.rows) mirror.rows = input.rows;
  mirror.value = input.value;
  return `${mirror.scrollHeight}px`;
}
