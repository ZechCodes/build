// The Files tab — a worktree explorer shared by all three surfaces (task,
// external worktree, plain folder). Left pane: the checkout's tree, with
// directories expanding in place (core/fileTree.js). Right pane: a strip of
// open-file tabs (core/fileTabs.js) over a per-type preview of the active one.
// Which directories are expanded, which files are open and which one is active
// are UI state, remembered per checkout.
//
// A workspace's Files is one tree over every directory the workspace has, one
// collapsible root per directory (#174, core/fileRoots.js). There a file is
// named by its root and its path together, each root reads and writes its own
// directory's records, and the open-file tabs stand across the roots,
// remembered per workspace.
//
// Both columns read the cache. A directory's listing is its `tree` record and
// a file's body is its `file` record. File-change pushes invalidate the affected
// records and the shown readers refresh them. Opening an invalidated file
// paints its cached body while refreshing it.
// A file too large for one record is kept as pages beside it (#95), read a
// page at a time by range as the reader scrolls (core/pagedFileView.js).
//
// A tab keeps its unsaved edits while another tab is active: switching away
// holds them in memory (not in any record), closing that tab asks first, and so
// does leaving the tab with any tab holding them.
//
// Over a checkout the sync layer does not walk (a workspace source, a project's
// own directory) nothing keeps those records true but this tab, so there they
// are a seed: painted at once, then read through anyway.
//
// SECURITY: every name/path is escaped. The HTML preview shell gives file
// scripts their own opaque, CSP-restricted frame. SVG and
// images render via `<img src="blob:...">` — never inlined into the DOM. The
// server fences the scope root and every path; this view never sends host paths.

import { esc, pickAFileText } from "../core/text.js";
import { directoryCacheId, syncWalksCheckout } from "../core/directoryScope.js";
import { directoryPageParams, fileTouchedByHint, normalizedDirectoryHint } from "../core/directoryPages.js";
import { createDirectoryWatcher } from "../core/directoryWatcher.js";
import { contextFor } from "../core/deviceContexts.js";
import { deviceSession } from "../core/deviceReconnect.js";
import { lazyViewReadsEnabled } from "../core/scopedSyncRuntime.js";
import { deleteCachedIfUnwritten, readCached, recordWriteOf, subscribeCache } from "../core/localCache.js";
import { FILE_RECORD_KIND, cacheFileBody, filePageReader, filePagesReadable } from "../core/cacheLifetime.js";
import {
  mountPagedFile,
  sourceLinesPainter,
  wholeBytesPainter,
  wholeTextPainter,
} from "../core/pagedFileView.js";
import { markdownHtml } from "../core/markdown.js";
import { langForPath } from "../core/highlight.js";
import { bindHtmlPreviews, decodeBase64Text, htmlPreviewHtml, mediaPreviewHtml, previewHasSourceToggle, previewModeFor, sourcePreviewHtml } from "../core/filePreview.js";
export { decodeBase64Text, mediaPreviewHtml, previewHasSourceToggle, previewModeFor, sourcePreviewHtml } from "../core/filePreview.js";
import { initPaneDrawer, paneDrawerHtml } from "../core/paneDrawer.js";
import { isDotenvPath, renderDotenvSourceHtml, SPOILER_DOTS } from "../core/secrets.js";
import { confirmAction } from "../core/confirm.js";
import { createFileViewerState, encodeBase64Text, fileBodyReading, fileModeTrayHtml, fileViewerModes, isMediaPath, sameFile } from "../core/fileViewer.js";
import { mountFileEditor } from "../core/fileEditor.js";
import { captureFileSelection } from "../core/fileSelection.js";
import { mountMeasuredHeight } from "../core/measuredInset.js";
import { mountFileTree } from "../core/fileTree.js";
import { locateRooted, mountFileRoots, rootedKey } from "../core/fileRoots.js";
import { mountFileTabs } from "../core/fileTabs.js";
import { createMediaBody, releaseMediaSource } from "../core/mediaBlob.js";
import { canStreamMedia } from "../core/mediaStream.js";
import { LOADING, mediaFailure, WAITING } from "../core/mediaPlaceholder.js";
import { cannotStream } from "../core/assetStream.js";
import { readFileAsset, streamedFileBody } from "../core/previewAsset.js";
import { fileTextAssetPages, readFileTextAsset, retryFileVersion } from "../core/fileTextAssets.js";
import { readHeldFile, watchHeldFile } from "../core/streamedFiles.js";
import { attachPreviewMedia, isPicturePath, showMediaCard } from "../core/previewMedia.js";
import { requestPriorityFields } from "../core/readRequests.js";
import { bridgeAdapter, bridgeCapabilities, onBridgeGreeted } from "../core/changeEvents.js";
import { mountFilesUploads } from "../core/filesUploads.js";
import { registerSyncRead, syncPaneShown } from "../core/syncVisibleScopes.js";
import { trailingRead } from "../core/trailingRead.js";

const FS_READ_MAX_BYTES = 1_048_576;
const filesDeviceId = (cacheScope) => cacheScope?.deviceId;
const fileFromRecord = (record) => record?.value?.stale ? undefined : record?.value?.file;
const shownFrom = (record) => {
  const file = fileFromRecord(record);
  return file ? { file } : { lost: record };
};
const READ_NOT_KEPT = "it did not finish loading. Close it and open it again.";

function bindPreviewMedia(host, body, preview) {
  const element = host.querySelector(".fmedia, .fimg");
  if (element) attachPreviewMedia(element, body, preview);
}

function releasePreviewMedia(host) {
  host.querySelectorAll(".fmedia, .fimg").forEach(releaseMediaSource);
}

function bindWholeMedia(host, preview, mode, sourceOverride, dotenv) {
  const { file } = preview;
  if (dotenv || sourceOverride || mode === "toolarge") return;
  if (fileBodyReading(file.mime) === "media" || mode === "svg") {
    bindPreviewMedia(host, [file.content_b64 || ""], preview);
  }
}

/** Whether the source view for `path`/`mode` should render as a masked dotenv
 *  file (secret-value spoilers). Only the source branch (never a rendered
 *  markdown/html/binary preview) masks. */
export function shouldMaskDotenv(path, mode, showSource) {
  return isDotenvPath(path) && (showSource || mode === "source") && mode !== "binary" && mode !== "toolarge";
}

/** Render the preview body HTML for a fs.read response + a source-override flag.
 *  `path` selects the syntax-highlighting grammar for the source branch. */
// eslint-disable-next-line complexity -- ratchet: previewBodyHtml is at 12, cap 10 — reduce it, then drop this line
function previewBodyHtml(path, file, showSource) {
  const mode = previewModeFor(file.mime, file.truncated);
  const truncNotice = file.truncated ? `<div class="ftrunc">truncated at 1 MiB</div>` : "";
  if (showSource || mode === "source") {
    if (mode === "binary" || mode === "toolarge") return sizePlaceholder(mode, file.size);
    return `${sourcePreviewHtml(path, decodeBase64Text(file.content_b64))}${truncNotice}`;
  }
  if (mode === "markdown") return `<div class="plan markdown">${markdownHtml(decodeBase64Text(file.content_b64))}</div>${truncNotice}`;
  if (mode === "html") return htmlPreviewHtml(file.content_b64);
  if (mode === "svg") return '<img class="fimg" alt="">';
  if (mode === "image") return '<img class="fimg" alt="" style="max-width:100%">';
  if (mode === "audio" || mode === "video") return mediaPreviewHtml(mode);
  return sizePlaceholder(mode, file.size);
}

const sizePlaceholder = (mode, size) =>
  `<div class="fbinary">${mode === "toolarge" ? "file too large to preview" : "binary file"} · ${Number(size) || 0} bytes</div>`;

/** Pure: the preview pane's container-less placeholder states. `idle` and
 *  `error` center a quiet block — the message, and an optional second line
 *  saying what would fill the pane; `loading` centers a throbber. */
export function previewPlaceholderHtml(kind, message = "", hint = "") {
  if (kind === "loading") return `<div class="throbber" role="status" aria-label="loading"></div>`;
  const hintLine = hint ? `<p class="fpidle-hint">${esc(hint)}</p>` : "";
  return `<div class="fpidle${kind === "error" ? " fpidle-error" : ""}"><p class="fpidle-msg">${esc(message)}</p>${hintLine}</div>`;
}

/** One checkout: a file is its path, under one root with no name. The root
 *  reads the scope at every use, because an adopted checkout moves it
 *  (`retargetScope`). */
const singleCheckout = (scopeNow) => {
  const root = { id: null, label: "", get scope() { return scopeNow(); } };
  return { roots: [root], locate: (key) => (key ? { root, path: key } : null), keyOf: (_root, path) => path };
};

/** A workspace's directories as roots: a file is its root and its path. */
const rootedCheckout = (roots, keepDraft) => {
  const known = new Map(roots.map((root) => [root.id, root]));
  return {
    roots,
    locate: (key) => {
      if (!key) return null;
      const found = locateRooted(roots, key);
      if (found) known.set(found.root.id, found.root);
      // A removed directory cannot discard edits in a file already open.
      return found || (keepDraft(key) ? locateRooted([...known.values()], key) : null);
    },
    keyOf: (root, path) => rootedKey(root.id, path),
  };
};

/**
 * renderFilesTab(body, { scope, callRpc, cacheScope }) — mount the browser into
 * `body`. `scope` is the plain server-resolved scope object ({task_id} /
 * {project_id[, worktree_id]}) spread into every fs.* call; `callRpc(method,
 * params)` is the app RPC (fs.* ride the app session, not the terminal socket);
 * `cacheScope` is the cache of the machine that checkout is on, handed down by
 * the view, and a mount without one saves nothing. No polling — fetches only on
 * navigation/selection. Returns { dispose() }.
 *
 * A project or workspace passes `roots` ([{ id, label, scope }], its directories in order)
 * instead of one `scope`, and `layoutEntityId`, the cache entity its
 * explorer-wide UI state (open tabs, folded roots) is filed under. `openAt`
 * then names its root too ({ rootId, path, line }), and `onFileOpen(path,
 * rootId)` hears which root the opened file is in.
 */
export function renderFilesTab(body, { scope, roots, readOnly, layoutEntityId, callRpc, cacheScope = null, openAt = null, onFileOpen = null, viewingContext = null }) {
  let disposed = false;
  // The tree and the preview are the two columns of the shell's two-column
  // primitive, so the browser's outer box measures like every other tab.
  // `#ftree` is the stable column (what the drawer slides, what the tab bar
  // pins to the bottom of); `.ftree-list` is the part the tree repaints —
  // splitting them is what lets a listing repaint the rows without taking the
  // tab bar below them with it. The preview column is the same split: the
  // open-file tabs stand still over `.fpdoc`, the part a file repaints.
  body.innerHTML = `<div class="files pane-split"><div class="ftree pane-list" id="ftree"><div class="ftree-list" role="tree" aria-label="Files"></div></div><div class="fpreview" id="fpreview"><div class="ftabs" role="tablist" aria-label="Open files" hidden></div><div class="fpdoc idle"></div></div>${paneDrawerHtml("files")}</div>`;
  const treeEl = body.querySelector("#ftree");
  const treeListEl = body.querySelector(".ftree-list");
  const tabStripEl = body.querySelector(".ftabs");
  const previewEl = body.querySelector(".fpdoc");
  const unbindHtmlPreviews = bindHtmlPreviews(previewEl);
  let stopPreviewHeadMeasurement = () => {};
  const measurePreviewHead = () => {
    stopPreviewHeadMeasurement();
    const head = previewEl.querySelector(".fphead");
    stopPreviewHeadMeasurement = mountMeasuredHeight(head, previewEl, "--file-preview-head");
  };
  // The placeholder states render container-less (no panel box), centered in
  // the preview area; only a loaded file gets the bordered panel back.
  const showPlaceholder = (kind, message, hint) => {
    stopPreviewHeadMeasurement();
    releasePreviewMedia(previewEl);
    previewEl.classList.add("idle");
    previewEl.innerHTML = previewPlaceholderHtml(kind, message, hint);
  };
  /** The same place for a picture or a video, which says what became of it. */
  const showPictureCard = (path, state) => {
    showPlaceholder("idle");
    showMediaCard(previewEl, pathOf(path), state, () => void retryPicture(path));
  };
  // Below the stacking width the tree is behind the drawer's trigger row rather
  // than beside the preview, so the empty state names it instead of pointing at
  // it.
  const showIdle = () => showPlaceholder("idle", "No file open", "Choose a file from the tree to read it here.");
  showIdle();

  // What the files here are named by: a path, or a root and a path. Everything
  // below holds a file by that key and asks here for its root and its path.
  const checkout = roots ? rootedCheckout(roots, (key) => dirtyPaths().has(key)) : singleCheckout(() => scope);
  const { locate } = checkout;
  const pathOf = (key) => locate(key)?.path ?? key;
  const openKey = openedKey(checkout, openAt);

  let requestedLine = openAt && openAt.line ? { path: openKey, line: openAt.line } : null;
  let sourceOverride = false; // per-selected-file "view source" toggle
  let viewerState = null;
  let editor = null;
  let selectedPath = null;
  let waitingPicture = null; // the path of a picture nothing could be asked for yet
  let fileRequest = 0;
  let reloadRequest = null;
  // A background tab's path → its viewer state, while it holds edits or a save
  // is out. The draft's own transitions live in createFileViewerState.
  const drafts = new Map();

  // On a narrow viewport the tree is a drawer over the preview. Only opening a
  // file closes it (the tree does that, below): a directory row, or a click
  // that only selects, is still part of choosing one, and closing the drawer
  // under it would put the choosing away mid-choice. Shut, the trigger over it
  // names the file being read — which the preview's own header says, and the
  // preview is behind the drawer.
  const drawer = initPaneDrawer(body.querySelector(".files"), {
    list: treeEl,
    summary: () => (selectedPath ? pathOf(selectedPath) : pickAFileText),
  });

  /** Every open file holding unsaved edits: the active one and any tab
   *  switched away from with edits in it. */
  const dirtyPaths = () => {
    const dirty = new Set([...drafts].filter(([, state]) => state.snapshot().unsaved).map(([path]) => path));
    if (selectedPath && viewerState?.snapshot().unsaved) dirty.add(selectedPath);
    return dirty;
  };

  const onBeforeUnload = (event) => {
    if (!dirtyPaths().size) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", onBeforeUnload);

  const confirmDiscard = (paths) => confirmAction({
    title: "Discard file edits?",
    intro: `Your unsaved changes to ${[...paths].map(pathOf).join(", ")} will be lost.`,
    confirmLabel: "Discard edits",
    danger: true,
  });

  const discardDirty = async () => {
    const dirty = dirtyPaths();
    return !dirty.size || confirmDiscard(dirty);
  };

  /** Reloading throws away only the shown file's edits, so only they are asked about. */
  const discardShownEdits = async () => !viewerState?.snapshot().unsaved || confirmDiscard([selectedPath]);

  const publishFileContext = () => {
    if (!viewingContext || !selectedPath) return;
    viewingContext.set({ version: 1, items: [{ kind: "file", path: pathOf(selectedPath) }] });
  };

  const publishContextSelection = (items) => {
    if (!viewingContext) return;
    if (viewingContext.setSelection) viewingContext.setSelection(items);
    else viewingContext.set({ version: 1, items: [{ kind: "file", path: pathOf(selectedPath) }, ...items] });
  };

  const publishEditorSelection = () => {
    const snapshot = viewerState?.snapshot();
    const items = [];
    if (snapshot?.mode === "edit" && snapshot.selection.end > snapshot.selection.start) {
      items.push({
        kind: "selection",
        path: pathOf(selectedPath),
        text: snapshot.value.slice(snapshot.selection.start, snapshot.selection.end),
        ...(snapshot.unsaved ? { unsaved: true } : {}),
      });
    }
    publishContextSelection(items);
  };

  const composerHasFocus = () => Boolean(document.activeElement?.closest?.(".thread-composer"));
  const selectionBelongsToReadingLayer = (selection, readingLayer) =>
    !selection?.anchorNode || readingLayer?.contains(selection.anchorNode);

  const onDocumentSelectionChange = () => {
    if (!selectedPath || viewerState?.snapshot().mode === "edit") return;
    const readingLayer = previewEl.querySelector(".file-reading-layer");
    const selection = document.getSelection();
    const items = captureFileSelection(readingLayer, pathOf(selectedPath), selection);
    if (items.length) {
      publishContextSelection(items);
      return;
    }
    if (!composerHasFocus() && selectionBelongsToReadingLayer(selection, readingLayer)) publishContextSelection([]);
  };
  document.addEventListener("selectionchange", onDocumentSelectionChange);

  // The local cache's address for one of a root's records. A project-scoped
  // checkout names no entity and takes no part.
  const rootAddress = (root, kind, sub) => {
    const entityId = root.cacheEntityId || directoryCacheId(root.scope);
    return entityId ? cacheScope?.address({ entityId, kind, sub }) || null : null;
  };

  /** Whether this tab is the only reader of a root's checkout. A run's or an
   *  external worktree's records are kept true by the sync layer, so what they
   *  hold is the answer. A workspace source's and a project's are not walked by
   *  anybody, so what they hold is the last visit's own work: a seed to paint
   *  at once, and never a reason to skip the read. */
  const rootReadsForItself = (root) => !syncWalksCheckout(root.scope, cacheScope?.deviceId);
  const readsForItself = (key) => rootReadsForItself(locate(key).root);
  const scopeOf = (key) => locate(key).root.scope;

  const fileAddress = (key) => {
    const at = locate(key);
    return at ? rootAddress(at.root, FILE_RECORD_KIND, at.path) : null;
  };

  const heldRecord = (address) => (address ? readCached(address) : Promise.resolve(undefined));

  /** Whether `address` still holds the write `written` names (recordWriteOf),
   *  asked after a wire call: its time is not which write it is. */
  const recordStill = (address, written) => async () => recordWriteOf(await heldRecord(address)) === written;

  let unwatchFile = null;

  /** Start a new selection, and end what the one before it was reading. */
  let selecting = new AbortController();
  const beginRequest = () => {
    selecting.abort();
    selecting = new AbortController();
    fileRequest += 1;
    return fileRequest;
  };

  const stillSelected = (request, path) =>
    !disposed && request === fileRequest && selectedPath === path;

  // Where the reader was in a paged file being painted again (a new version
  // of it), carried over until the pages painted reach that far again.
  let carriedScroll = null;

  const adoptFile = (path, file) => {
    const selection = editor?.selection();
    editor?.dispose();
    editor = null;
    if (file.paged && viewerState?.snapshot().file.paged) {
      carriedScroll = previewEl.querySelector(".file-reading-layer")?.scrollTop || null;
    }
    renderPreview(path, file, viewerState?.snapshot().mode, selection);
  };

  const restoreCarriedScroll = (scroller) => {
    if (!carriedScroll) return;
    scroller.scrollTop = carriedScroll;
    if (scroller.scrollTop >= carriedScroll) carriedScroll = null;
  };

  /** A record of the selected file arrived: the draft decides whether it is
   *  the same file, a change on disk its edits are kept over, or a fresh
   *  read to show. */
  const takeSelectedFile = (path, request, file) => {
    if (!file || !stillSelected(request, path)) return false;
    if (reloadRequest === request) {
      reloadRequest = null;
      editor?.dispose();
      editor = null;
      renderPreview(path, file);
      return true;
    }
    if (!viewerState) {
      renderPreview(path, file);
      return true;
    }
    if (viewerState.recordArrived(file) === "adopt") adoptFile(path, file);
    else paintEditStatus();
    return true;
  };

  const rereadSelectedFile = async (path, request) => {
    takeSelectedFile(path, request, fileFromRecord(await readHeldFile(fileAddress(path))));
  };

  const watchFile = (path, request) => {
    unwatchFile?.();
    unwatchFile = null;
    const address = fileAddress(path);
    if (!address) return;
    unwatchFile = watchHeldFile(address, () => void rereadSelectedFile(path, request));
  };

  /** The reader of one page of `path` by range (#95). It asks at each read
   *  whether the bridge can page, so the view holding it never does. */
  const textPageReader = (path, file, reportMove) =>
    fileTextAssetPages(filesDeviceId(cacheScope), scopeOf(path), pathOf(path), file, selecting.signal, reportMove);
  const rpcPageReader = (path, file) =>
    filePageReader(cacheScope?.deviceId, (range) => {
      const params = { ...scopeOf(path), path: pathOf(path), range };
      return fileBodyReading(file?.mime) === "media"
        ? callRpc("fs.read", params, requestPriorityFields("background"))
        : callRpc("fs.read", params);
    }, file?.mime);
  const pageReader = (path, file, reportMove = true) => {
    const readRpc = rpcPageReader(path, file);
    return (offset, bytes) => (textPageReader(path, file, reportMove) ?? readRpc)(offset, bytes);
  };

  /** What a store decides by, after an answer (so after a greeting): the page
   *  reader where this bridge can page, or null where it cannot. */
  const storePageReader = (path, file, useAssets = true) => {
    if (useAssets && textPageReader(path, file)) return pageReader(path, file, false);
    return filePagesReadable(cacheScope?.deviceId) ? rpcPageReader(path, file) : null;
  };

  const readTextAsset = (path, signal) => fileAddress(path) && readFileTextAsset(
    filesDeviceId(cacheScope), scopeOf(path), pathOf(path),
    (range) => callRpc("fs.read", { ...scopeOf(path), path: pathOf(path), range }), signal,
  );

  /** Store one pulled body — whole, or as pages when it is too large for one
   *  record — and then read the stored record back: the view paints what the
   *  cache holds, never the answer. A mount handed no cache has nowhere to
   *  store, so it shows the answer as it came. Where the cache holds no file
   *  to show, answers what it does hold as `lost`. */
  const storePulledFile = async (path, file, previousWrite, current, overtaken, useAssets) => {
    const address = fileAddress(path);
    if (!address) return { file };
    const before = await readHeldFile(address);
    if (!current()) return {};
    if (before.written !== previousWrite) return shownFrom(before);
    if (overtaken()) return { lost: before };
    const sameWrite = recordStill(address, previousWrite);
    await cacheFileBody({
      deviceId: address.deviceId, entityId: address.entityId, path: address.sub, file,
      readPage: storePageReader(path, file, useAssets), still: async () => await sameWrite() && current(), written: previousWrite,
    });
    const after = await readHeldFile(address);
    return current() ? shownFrom(after) : {};
  };

  // A paged file is started over from its first page at most once off each
  // version, and never off the version its own start-over wrote: the next
  // start goes with a record somebody else wrote (a push's refresh), so a
  // file written to all the time cannot spin the view. `path\nof` keys.
  let restartedFrom = null;
  let restartedTo = null;

  const readWithVersionRetry = (path, read, current) => isMediaPath(pathOf(path)) ? read(true)
    : retryFileVersion(() => read(true), async () => {
      try {
        return await read(false);
      } catch (cause) {
        throw Object.assign(new Error("Could not read this file.", { cause }), { code: "file_read_retry" });
      }
    }, current);

  /** Read a paged file again from its first page. The cache announcement
   *  repaints the viewer after the new record is stored. */
  const storeRestartedFile = async (path, file, address, signal, current) => {
    const written = recordWriteOf(await heldRecord(address));
    const unchanged = recordStill(address, written);
    return readWithVersionRetry(path, async (useAssets) => {
      const refreshed = useAssets ? await readTextAsset(path, signal) ?? file : await readLegacyFileAnswer(path);
      return cacheFileBody({
        deviceId: address.deviceId, entityId: address.entityId, path: address.sub, file: refreshed,
        readPage: storePageReader(path, refreshed, useAssets), still: () => current() && unchanged(), written,
      });
    }, current);
  };
  const versionKey = (path, file) => `${path}\n${file?.of}`;
  const runFileRestart = async (path, file, address, key) => {
    const signal = selecting.signal;
    const view = viewerState;
    const current = () => !signal.aborted && editorIsCurrent(path, view);
    restartedFrom = key;
    let stored = false;
    try {
      stored = await storeRestartedFile(path, file, address, signal, current);
      if (stored && !signal.aborted) restartedTo = versionKey(path, fileFromRecord(await heldRecord(address)));
    } catch (error) {
      if (current() && error?.code === "file_read_retry") showFileRetry(path);
    } finally {
      if (!stored && restartedFrom === key) restartedFrom = null;
    }
  };

  const restartPagedFile = (path, file) => {
    const address = fileAddress(path);
    const key = versionKey(path, file);
    if (!address || !storePageReader(path, file) || key === restartedFrom || key === restartedTo) return;
    void runFileRestart(path, file, address, key);
  };

  /** Media over the asset GET, which answers bytes for the cache and so
   *  takes a file kept there. */
  const readMediaAsset = async (path, signal) => {
    const address = isMediaPath(pathOf(path)) ? fileAddress(path) : null;
    if (!address) return null;
    const held = fileFromRecord(await heldRecord(address));
    return readFileAsset(address.deviceId, scopeOf(path), pathOf(path), { held, signal });
  };

  const readFileAnswer = async (path, signal) =>
    await readMediaAsset(path, signal) ?? await readTextAsset(path, signal) ?? readLegacyFileAnswer(path);

  const readLegacyFileAnswer = (path) => {
    const raw = bridgeCapabilities(cacheScope?.deviceId)?.bodies?.mediaRawPages === true && isMediaPath(pathOf(path));
    const params = {
      ...scopeOf(path), path: pathOf(path),
      ...(raw ? { range: { offset: 0, bytes: FS_READ_MAX_BYTES, raw: true } } : {}),
    };
    return raw ? callRpc("fs.read", params, requestPriorityFields("background")) : callRpc("fs.read", params);
  };

  /** Whether a file not held at `written` has been written since. Its
   *  write may be evicted again before the read under way answers, and "not
   *  held" would then look like nothing happened. */
  const watchForWrite = (path, written) => {
    const address = written === null ? fileAddress(path) : null;
    let seen = false;
    const stop = address ? subscribeCache(address, () => { seen = true; }) : () => {};
    return { seen: () => seen, stop };
  };

  const readAndStore = async (path, request, previousWrite, active) => {
    const current = () => stillSelected(request, path) && active();
    if (!current()) return {};
    const written = watchForWrite(path, previousWrite);
    const signal = selecting.signal;
    const read = async (useAssets) => {
      const file = await (useAssets ? readFileAnswer(path, signal) : readLegacyFileAnswer(path));
      if (!current()) return {};
      return storePulledFile(path, file, previousWrite, current, written.seen, useAssets);
    };
    try {
      return await readWithVersionRetry(path, read, current) ?? {};
    } catch (error) {
      return current() ? { error } : {};
    } finally {
      written.stop();
    }
  };

  /** Whether a file on screen went stale, which its own refresh reads. */
  const refreshIsDue = (request, record) => Boolean(viewerState && record.value?.stale) && reloadRequest !== request;

  /** Read `path` into the cache and answer the file to show. Where that leaves
   *  none (its record went, or an overtaken answer was dropped) it is read
   *  once more, from the record as it is by then, and after that it is an
   *  error: only a read given up on, or left to a refresh, answers nothing. */
  const pullFile = async (path, request, previousWrite, active = () => true) => {
    const first = await readAndStore(path, request, previousWrite, active);
    if (!first.lost) return first;
    if (refreshIsDue(request, first.lost)) return {};
    const second = await readAndStore(path, request, first.lost.written, active);
    return second.lost ? { error: new Error(READ_NOT_KEPT) } : second;
  };

  const setText = (element, value) => {
    if (element) element.textContent = value;
  };

  /** A save came back, to whichever tab is shown by now: the tab strip
   *  always hears of it; the preview only when it is this file's. A draft
   *  left clean under a newer record reads that record. */
  const afterSave = (path, state, written) => {
    tabs.refresh();
    if (disposed || viewerState !== state) return;
    const stale = state.snapshot().stale;
    if (stale) return adoptFile(path, stale);
    if (written) {
      setText(previewEl.querySelector(".fpsize"), `${Number(written.size) || 0} bytes`);
      setText(treeListEl.querySelector(".frow.sel .fsize"), String(Number(written.size) || 0));
    }
    paintEditStatus();
    publishEditorSelection();
  };

  const beginFileSelection = (path) => {
    if (requestedLine?.path !== path) requestedLine = null;
    onFileOpen?.(pathOf(path), locate(path).root.id);
    tree.setOpenPath(path);
    sourceOverride = false;
    editor?.dispose();
    editor = null;
    viewerState = null;
    selectedPath = path;
    drawer.refresh();
    viewingContext?.clearSelection?.();
    publishFileContext();
    stopPagedView();
    carriedScroll = null;
  };

  const editorIsCurrent = (path, state) =>
    !disposed && selectedPath === path && viewerState === state;

  const showFileResult = (path, request, result, errorPrefix = "cannot read") => {
    if (!stillSelected(request, path)) return;
    if (result.error) {
      if (!viewerState) showReadFailure(path, result.error, errorPrefix);
      return;
    }
    if (result.file) takeSelectedFile(path, request, result.file);
  };

  const showFileRetry = (path) => {
    stopPagedView();
    viewerState = null;
    showPlaceholder("error", "Could not read this file.");
    const retry = document.createElement("button");
    retry.className = "btn mini";
    retry.type = "button";
    retry.textContent = "Retry";
    retry.onclick = () => {
      if (disposed || path !== selectedPath) return;
      restartedFrom = restartedTo = null;
      showFileLoading(path);
      void rebindSelectedFile(path);
    };
    previewEl.querySelector(".fpidle").append(retry);
  };

  const showReadFailure = (path, error, errorPrefix) => {
    if (error.code === "file_read_retry") return showFileRetry(path);
    if (!isPicturePath(pathOf(path))) return showPlaceholder("error", `${errorPrefix}: ${error.message || "error"}`);
    const state = mediaFailure(error);
    waitingPicture = state === WAITING ? path : null;
    showPictureCard(path, state);
  };
  const showFileLoading = (path) =>
    isPicturePath(pathOf(path)) ? showPictureCard(path, LOADING) : showPlaceholder("loading");

  const takeHeldFile = (path, request, address, { value, written }) => {
    const held = value?.file;
    if (!held) return false;
    takeSelectedFile(path, request, held);
    // Nothing refreshes a streamed video's facts between openings.
    if (value.stale || held.streamed || readsForItself(path)) return false;
    // Stored again only while the record is still the one shown: a push that
    // landed since the read is newer, and this copy must not write over it.
    if (address) {
      void cacheFileBody({
        deviceId: address.deviceId, entityId: address.entityId, path: address.sub, file: held,
        still: recordStill(address, written), written,
      });
    }
    return true;
  };

  const selectFile = async (path) => {
    if (disposed || path === selectedPath) return;
    const request = beginRequest();
    // The tab names the file it is standing in, so the URL can say so too.
    beginFileSelection(path);
    watchFile(path, request);
    const address = fileAddress(path);
    const held = await readHeldFile(address);
    if (!stillSelected(request, path)) return;
    if (!held.value?.file) showFileLoading(path);
    if (takeHeldFile(path, request, address, held)) return;
    const result = await pullFile(path, request, held.written);
    showFileResult(path, request, result);
  };

  /** A directory moved to a different cache namespace. Keep its loaded viewer
   * and pull afresh: the destination's held body may belong to another root. */
  const rebindSelectedFile = async (path) => {
    const previousView = viewerState;
    const request = beginRequest();
    watchFile(path, request);
    const record = await heldRecord(fileAddress(path));
    if (!stillSelected(request, path)) return;
    const result = await pullFile(path, request, recordWriteOf(record));
    showFileResult(path, request, result);
    if (result.file && stillSelected(request, path) && viewerState === previousView && pagedView) {
      carriedScroll = previewEl.querySelector(".file-reading-layer")?.scrollTop || null;
      paintReadingMode(path, viewerState.snapshot());
    }
  };

  /** Read a picture again from its card. A file that comes back as it was is
   *  still painted again, so the card says what became of this attempt. */
  const retryPicture = async (path) => {
    if (disposed || selectedPath !== path) return;
    const shown = viewerState;
    if (!shown) showPictureCard(path, LOADING);
    await rebindSelectedFile(path);
    if (shown && editorIsCurrent(path, shown) && shown.snapshot().mode !== "edit") paintReadingMode(path, shown.snapshot());
  };
  const unwatchGreetings = onBridgeGreeted((deviceId) => {
    if (deviceId !== filesDeviceId(cacheScope) || !waitingPicture || viewerState) return;
    const path = waitingPicture;
    waitingPicture = null;
    void retryPicture(path);
  });

  const selectedFileShown = () => !disposed && Boolean(selectedPath) && syncPaneShown(previewEl);
  const refreshSession = () => deviceSession(filesDeviceId(cacheScope));
  const refreshJobs = new Map();
  const refreshInBackground = trailingRead(async (path) => {
    const { request, active, onlyStale, session } = refreshJobs.get(path);
    refreshJobs.delete(path);
    const current = () => active() && refreshSession() === session;
    if (!stillSelected(request, path) || !current()) return;
    const held = await readHeldFile(fileAddress(path));
    if (onlyStale && !held.value?.stale) return;
    const result = await pullFile(path, request, held.written, current);
    if (current()) showFileResult(path, request, result);
  }, { generationOf: refreshSession });

  const refreshSelectedFile = (active, { files, onlyStale } = {}) => {
    const path = selectedPath;
    if (!path || !active()) return;
    if (files && !fileTouchedByHint(pathOf(path), normalizedDirectoryHint(files))) return;
    refreshJobs.set(path, { request: fileRequest, active, onlyStale: onlyStale || Boolean(files), session: refreshSession() });
    return refreshInBackground(path);
  };
  const unregisterSyncFile = registerSyncRead(
    () => selectedPath ? fileAddress(selectedPath) : null, refreshSelectedFile, selectedFileShown,
  );
  const refreshOnVisible = () => {
    if (selectedFileShown()) void refreshSelectedFile(selectedFileShown, { onlyStale: true });
  };
  document.addEventListener("visibilitychange", refreshOnVisible);

  // Reveal/hide is EPHEMERAL: a fresh renderPreview re-derives the secrets and
  // starts fully masked, so any repaint/navigation resets to the hidden state.
  const wireDotenvSpoilers = (secrets) => {
    const spoilers = [...previewEl.querySelectorAll(".spoiler[data-secret-index]")];
    // The real values live in `secrets` (JS state) — never in the DOM — until a
    // reveal swaps one in via textContent (never innerHTML, so no markup runs).
    const setSpoiler = (span, reveal) => {
      span.textContent = reveal ? secrets[+span.dataset.secretIndex] : SPOILER_DOTS;
      span.classList.toggle("on", reveal);
    };
    spoilers.forEach((span) => (span.onclick = () => setSpoiler(span, !span.classList.contains("on"))));
    const revealAll = previewEl.querySelector("#fpreveal");
    if (revealAll) {
      let shown = false;
      revealAll.onclick = () => {
        shown = !shown;
        spoilers.forEach((span) => setSpoiler(span, shown));
        revealAll.textContent = shown ? "Hide all" : "Reveal all";
      };
    }
  };

  /** The draft takes the answer as soon as it comes, whichever tab is shown;
   *  the record is written through after, and its push is the same file. */
  const saveEditor = async (path) => {
    const state = viewerState;
    const baseline = state.snapshot().file;
    const write = state.submit();
    if (!write) return;
    paintEditStatus();
    const address = fileAddress(path);
    // The record as the save leaves, read beside the write rather than before it.
    const before = heldRecord(address);
    let written;
    try {
      written = await callRpc("fs.write", {
        ...scopeOf(path),
        path: pathOf(path),
        content_b64: encodeBase64Text(write.value),
        expected_revision: write.revision,
      });
    } catch (error) {
      state.saveFailed(error);
      return afterSave(path, state, null);
    }
    state.saveSucceeded(written);
    afterSave(path, state, written);
    await storeWrittenFile(address, written, baseline, recordWriteOf(await before));
  };

  /** Replace the submitted baseline while it still stands. A competing
   *  revision or a filesystem hint can arrive while the save is in flight. */
  const storeWrittenFile = async (address, written, baseline, previousWrite) => {
    if (!address) return false;
    const current = await heldRecord(address);
    const held = current?.value;
    const expectedWrite = recordWriteOf(current);
    const matchesBaseline = held?.file ? sameFile(held.file, baseline) : expectedWrite === previousWrite;
    if (!matchesBaseline || held?.stale) return false;
    const kept = await cacheFileBody({ deviceId: address.deviceId, entityId: address.entityId,
      path: address.sub, file: written, written: expectedWrite });
    if (!kept) await deleteCachedIfUnwritten([{ address, record: current }]);
    return kept;
  };

  const reloadEditor = async (path) => {
    const expectedState = viewerState;
    if (!await discardShownEdits()) return;
    if (!editorIsCurrent(path, expectedState)) return;
    const request = beginRequest();
    // A newer cache result can fulfill a confirmed reload even if its own
    // RPC is overtaken by a file hint. New typing cancels that discard intent.
    reloadRequest = request;
    watchFile(path, request);
    const before = await heldRecord(fileAddress(path));
    const result = await pullFile(path, request, recordWriteOf(before));
    if (!stillSelected(request, path) || reloadRequest !== request) return;
    if (result.error) {
      reloadRequest = null;
      setText(previewEl.querySelector(".file-save-status"), result.error.message || "Reload failed");
      return;
    }
    takeSelectedFile(path, request, result.file);
  };

  const paintEditor = (path, snapshot) => {
    const bodyHost = previewEl.querySelector(".file-editor-layer");
    editor = mountFileEditor(bodyHost, {
      value: snapshot.value,
      selection: snapshot.selection,
      onEdit: (value, selection) => {
        reloadRequest = null;
        viewerState.edit(value, selection);
        paintEditStatus();
        publishEditorSelection();
      },
      onSelection: (selection) => {
        viewerState.edit(viewerState.snapshot().value, selection);
        publishEditorSelection();
      },
    });
    previewEl.querySelector(".file-save").onclick = () => saveEditor(path);
    previewEl.querySelector(".file-reload").onclick = () => reloadEditor(path);
    paintEditStatus();
  };

  const statusText = (snapshot) => (snapshot.disk ? "File changed on disk" : snapshot.error || "");

  /** Paint the shown draft's state: Unsaved while it holds anything not on
   *  disk, Save only when there are edits and no save is out, the disk change
   *  or the refusal, and Reload whenever the file on disk is not the baseline. */
  const paintEditStatus = () => {
    const snapshot = viewerState.snapshot();
    const dirty = previewEl.querySelector(".file-dirty");
    const save = previewEl.querySelector(".file-save");
    const reload = previewEl.querySelector(".file-reload");
    if (dirty) dirty.hidden = !snapshot.unsaved;
    if (save) save.disabled = snapshot.status !== "dirty";
    setText(previewEl.querySelector(".file-save-status"), statusText(snapshot));
    if (reload) reload.hidden = !(snapshot.disk || snapshot.conflict);
    tabs.refresh();
  };

  const previewFile = (snapshot) => snapshot.modes.length && !snapshot.file.paged ? ({
      ...snapshot.file,
      content_b64: encodeBase64Text(snapshot.value),
      size: new TextEncoder().encode(snapshot.value).length,
    }) : snapshot.file;

  let pagedView = null;
  const stopPagedView = () => {
    releasePreviewMedia(previewEl);
    pagedView?.dispose();
    pagedView = null;
  };

  const mediaPreview = (key, file) => ({ path: pathOf(key), file, onRetry: () => void retryPicture(key) });

  /** How a paged file is painted in `mode`: its source a page at a time, a
   *  dotenv file masked as a whole, or what the viewer shows whole once every
   *  byte is held. Null for what shows as its size alone. */
  const pagedPainter = (key, file, mode) => {
    const path = pathOf(key);
    if (shouldMaskDotenv(path, mode, sourceOverride)) {
      return wholeTextPainter((content, text) => {
        const dotenv = renderDotenvSourceHtml(text);
        content.innerHTML = dotenv.html;
        wireDotenvSpoilers(dotenv.secrets);
      });
    }
    if (sourceOverride || mode === "source" || mode === "markdown") return sourceLinesPainter(langForPath(path));
    if (mode === "binary" || mode === "toolarge") return null;
    const media = fileBodyReading(file.mime) === "media" || mode === "svg";
    return wholeBytesPainter((content, body) => {
      releasePreviewMedia(content);
      content.innerHTML = previewBodyHtml(path, { ...file, content_b64: media ? "" : body }, false);
      if (media) bindPreviewMedia(content, createMediaBody(body, file.mime), mediaPreview(key, file));
    }, { asPages: media });
  };

  /** A file kept as pages is painted from them, never from an answer. */
  const paintPagedFile = (host, path, file) => {
    const mode = previewModeFor(file.mime, file.truncated);
    const painter = pagedPainter(path, file, mode);
    if (!painter) {
      host.innerHTML = sizePlaceholder(mode, file.size);
      return;
    }
    pagedView = mountPagedFile(host, {
      head: fileAddress(path),
      file,
      readPage: pageReader(path, file),
      restart: () => restartPagedFile(path, file),
      painter,
      releaseCompletedPages: !sourceOverride && (fileBodyReading(file.mime) === "media" || mode === "svg"),
      // A link to a line lands once the page holding it is painted, and a
      // new version's reader is put back where they were.
      onPaint: () => {
        scrollRequestedLineIntoView(path);
        restoreCarriedScroll(host);
      },
    });
  };

  /** Leave a preview its record can no longer show, for what `next` puts there. */
  const leavePreview = (path, state, next) => {
    if (!editorIsCurrent(path, state)) return;
    viewerState = null;
    next();
  };

  /** A video kept as its facts alone plays from the bridge, and is read again
   *  where the connection or the browser cannot play it from there. */
  const paintStreamedFile = async (host, path, file) => {
    const state = viewerState;
    const readAgain = () => leavePreview(path, state, () => void retryPicture(path));
    const cannotPlay = () => cannotStream(cacheScope.deviceId);
    host.innerHTML = mediaPreviewHtml("video");
    if (cannotPlay() || !(await canStreamMedia())) return readAgain();
    if (!host.isConnected || !editorIsCurrent(path, state)) return;
    bindPreviewMedia(host, streamedFileBody(cacheScope.deviceId, scopeOf(path), { ...file, path: pathOf(path) }), {
      ...mediaPreview(path, file),
      onLost: (error) => (cannotPlay() ? readAgain() : leavePreview(path, state, () => showReadFailure(path, error, "cannot read"))),
    });
  };

  const paintReadingMode = (path, snapshot) => {
    const host = previewEl.querySelector(".file-reading-layer");
    const file = previewFile(snapshot);
    const mode = previewModeFor(file.mime, file.truncated);
    sourceOverride = snapshot.mode === "source";
    stopPagedView();
    if (file.streamed) return void paintStreamedFile(host, path, file);
    if (file.paged) return paintPagedFile(host, path, file);
    const dotenv = shouldMaskDotenv(pathOf(path), mode, sourceOverride)
      ? renderDotenvSourceHtml(snapshot.value)
      : null;
    const truncNotice = dotenv && file.truncated ? `<div class="ftrunc">truncated at 1 MiB</div>` : "";
    host.innerHTML = dotenv ? dotenv.html + truncNotice : previewBodyHtml(pathOf(path), file, sourceOverride);
    bindWholeMedia(host, mediaPreview(path, file), mode, sourceOverride, dotenv);
    if (dotenv) wireDotenvSpoilers(dotenv.secrets);
    scrollRequestedLineIntoView(path);
  };

  const showViewerMode = (path) => {
    const snapshot = viewerState.snapshot();
    const editing = snapshot.mode === "edit";
    previewEl.querySelector(".file-reading-layer").hidden = editing;
    previewEl.querySelector(".file-editor-layer").hidden = !editing;
    const editActions = previewEl.querySelector(".file-edit-actions");
    if (editActions) editActions.hidden = !editing;
    previewEl.querySelectorAll("[data-file-mode]").forEach((button) => {
      const active = button.dataset.fileMode === snapshot.mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", String(active));
    });
    if (editing && !editor) paintEditor(path, snapshot);
    else if (!editing) paintReadingMode(path, snapshot);
    paintEditStatus();
    if (editing) publishEditorSelection();
  };

  const paintViewer = (path) => {
    stopPagedView();
    const snapshot = viewerState.snapshot();
    previewEl.classList.remove("idle");
    const actions = snapshot.modes.includes("edit") ? '<div class="file-edit-actions" hidden><span class="file-dirty" hidden>Unsaved</span><span class="file-save-status"></span><button type="button" class="btn mini file-reload" hidden>Reload</button><button type="button" class="btn mini file-save">Save</button></div>' : "";
    const tray = fileModeTrayHtml(snapshot.modes, snapshot.mode);
    const file = snapshot.file;
    previewEl.innerHTML = `
      <div class="fphead"><span class="fppath mono">${esc(pathOf(path))}</span><span class="fpsize mono">${Number(file.size) || 0} bytes</span>${tray}${actions}</div>
      <div class="fpbody file-reading-layer"></div><div class="fpbody file-editor-layer"></div>`;
    measurePreviewHead();
    previewEl.querySelectorAll("[data-file-mode]").forEach((button) => {
      button.onclick = () => {
        if (editor) viewerState.edit(viewerState.snapshot().value, editor.selection());
        viewerState.choose(button.dataset.fileMode);
        showViewerMode(path);
      };
    });
    showViewerMode(path);
  };

  const renderPreview = (path, file, mode, selection) => {
    viewingContext?.clearSelection?.();
    const text = fileViewerModes(file).length ? decodeBase64Text(file.content_b64) : "";
    viewerState = createFileViewerState({ file, text });
    viewerState.choose(mode);
    const { value } = viewerState.snapshot();
    if (selection) viewerState.edit(value, {
      start: Math.min(selection.start, value.length), end: Math.min(selection.end, value.length),
    });
    paintViewer(path);
  };

  const scrollRequestedLineIntoView = (path) => {
    if (!requestedLine || requestedLine.path !== path) return;
    const row = previewEl.querySelector(`.fsrc tr[data-new-line="${requestedLine.line}"]`);
    if (!row || typeof row.scrollIntoView !== "function") return;
    requestedLine = null;
    row.scrollIntoView({ block: "center" });
  };

  /** Keep the active file's viewer while another tab is shown, when it holds
   *  edits or has a save out — the editor's caret with it. */
  const holdActiveDraft = () => {
    if (!selectedPath || !viewerState?.snapshot().unsaved) return;
    if (editor) viewerState.edit(viewerState.snapshot().value, editor.selection());
    drafts.set(selectedPath, viewerState);
  };

  /** Show a held draft again, and read its file's record: a change on disk
   *  from before the switch, or while it was away, is warned of again. */
  const resumeDraft = (path, state) => {
    drafts.delete(path);
    const request = beginRequest();
    beginFileSelection(path);
    viewerState = state;
    paintViewer(path);
    watchFile(path, request);
    void rereadSelectedFile(path, request);
  };

  const showNothing = () => {
    beginRequest();
    stopPagedView();
    unwatchFile?.();
    unwatchFile = null;
    editor?.dispose();
    editor = null;
    viewerState = null;
    selectedPath = null;
    onFileOpen?.(null);
    tree.setOpenPath(null);
    drawer.refresh();
    viewingContext?.clear?.();
    showIdle();
  };

  /** The active tab moved: show its file — its held edits if it has any, else
   *  its record. */
  const showFile = (path) => {
    holdActiveDraft();
    if (!path) return showNothing();
    const draft = drafts.get(path);
    if (draft) return resumeDraft(path, draft);
    void selectFile(path);
  };

  /** A tab closed for good (its edits already confirmed away): nothing it
   *  held may come back as a draft. */
  const forgetFile = (path) => {
    drafts.delete(path);
    if (path === selectedPath) viewerState?.revert();
  };

  // The checkout's own UI state (open tabs, expanded directories), or — across
  // a workspace's roots — the workspace's.
  const layoutAddress = (sub) =>
    roots ? cacheScope?.address({ entityId: layoutEntityId, kind: "ui-files", sub }) || null : rootAddress(checkout.roots[0], "ui-files", sub);

  const finePointer = () => window.matchMedia?.("(pointer: fine)").matches === true;

  /** One root's explorer: its listings, its expanded set, its reads. */
  const treeFor = (root) => ({
    listingAddress: (dir) => rootAddress(root, "tree", dir),
    stateAddress: rootAddress(root, "ui-files", "tree"),
    readsForItself: () => rootReadsForItself(root),
    keepHeldOnError: Boolean(root.scope?.project_id) || lazyViewReadsEnabled(cacheScope?.deviceId),
    listDirectory: (dir, continuation) => callRpc("fs.tree", { ...root.scope, path: dir, ...directoryPageParams(cacheScope?.deviceId, continuation) }),
    readOpening: () => contextFor(cacheScope?.deviceId)?.greeted ?? bridgeAdapter(cacheScope?.deviceId),
    watchDirectory: (visible, onVisible, onHidden) => createDirectoryWatcher({ deviceId: cacheScope?.deviceId, visible, onVisible, onHidden,
      scopeOf: () => root.scope, entityIdOf: () => rootAddress(root, "tree", "")?.entityId,
      active: () => !disposed && Boolean(cacheScope?.active()),
    }),
    finePointer,
  });
  const openFromTree = (key) => {
    drawer.close();
    void tabs.open(key);
  };

  /** A file the New menu just made: its path may still hold the body of a
   *  file deleted there before, and an ignored path sends no push to replace
   *  it. Read it into the cache first, so an open tab of that path repaints
   *  through its watch and a new one opens on the new body. A body written
   *  while the read was out (a save, a push) is newer, and stays. */
  const openCreated = async (key) => {
    const address = fileAddress(key);
    const before = await heldRecord(address);
    const written = recordWriteOf(before);
    try {
      const file = await readFileAnswer(key);
      if (address) {
        await cacheFileBody({
          deviceId: address.deviceId, entityId: address.entityId, path: address.sub, file,
          readPage: storePageReader(key, file), still: recordStill(address, written), written,
        });
      }
    } catch {
      if (address) await deleteCachedIfUnwritten([{ address, record: before }]);
    }
    if (!disposed) openFromTree(key);
  };

  const tree = roots
    ? mountFileRoots(treeListEl, { roots, collapsedAddress: layoutAddress("roots"), treeFor, onOpen: openFromTree })
    : mountFileTree(treeListEl, { ...treeFor(checkout.roots[0]), onOpen: (path) => openFromTree(path) });

  const tabs = mountFileTabs(tabStripEl, {
    stateAddress: layoutAddress("tabs"),
    dirtyPaths,
    confirmClose: (path) => confirmDiscard([path]),
    onClose: forgetFile,
    onShow: showFile,
    initial: openKey,
    locate,
  });

  const uploadView = mountFilesUploads({
    readOnly, treeEl, viewerEl: body.querySelector("#fpreview"), roots: checkout.roots,
    keyOf: checkout.keyOf, tree, callRpc, deviceId: filesDeviceId(cacheScope),
    listingAddress: (root, parent) => rootAddress(root, "tree", parent),
    onOpen: (key) => void openCreated(key),
  });

  if (openKey) void tree.reveal(openKey);

  return {
    refreshReadOnly: () => uploadView.refreshReadOnly(),
    dispose() {
      disposed = true;
      beginRequest();
      uploadView.dispose();
      tree.dispose();
      unregisterSyncFile();
      tabs.dispose();
      unwatchFile?.();
      unwatchFile = null;
      stopPagedView();
      stopPreviewHeadMeasurement();
      unbindHtmlPreviews();
      editor?.dispose();
      viewingContext?.clear?.();
      unwatchGreetings();
      document.removeEventListener("visibilitychange", refreshOnVisible);
      document.removeEventListener("selectionchange", onDocumentSelectionChange);
      window.removeEventListener("beforeunload", onBeforeUnload);
      drawer.dispose();
    },
    updateRoots(next) {
      if (disposed || !roots) return;
      const previousAddress = selectedPath ? fileAddress(selectedPath) : null;
      tree.updateRoots(next);
      // Rebind only the surviving selection, before tabs may select another
      // file. Its new selection owns its own request counter and cache read.
      if (selectedPath && locate(selectedPath) && JSON.stringify(previousAddress) !== JSON.stringify(fileAddress(selectedPath))) {
        void rebindSelectedFile(selectedPath);
      }
      tabs.reconcile();
    },
    canLeave: discardDirty,
    hasUnsavedChanges: () => dirtyPaths().size > 0,
    retargetScope: (nextScope) => {
      scope = nextScope;
      tree.relist();
      if (selectedPath) {
        const request = beginRequest();
        watchFile(selectedPath, request);
        void rereadSelectedFile(selectedPath, request);
      }
    },
  };
}

/** The key the file a route names is held by, or null for none: its path in a
 *  single checkout, its root and path across a workspace's (the route's root,
 *  else the first). */
function openedKey(checkout, openAt) {
  if (!openAt?.path) return null;
  const root = checkout.roots.find((candidate) => candidate.id === openAt.rootId) || checkout.roots[0];
  return root ? checkout.keyOf(root, openAt.path) : null;
}

export { FS_READ_MAX_BYTES };
