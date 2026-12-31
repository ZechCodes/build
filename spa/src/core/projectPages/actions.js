// What the app does when a page asks for it (#410): draws a preview, opens the
// viewer, saves a version, goes to its task, or starts a request about it.

import { saveAsset } from "../assetSave.js";
import { contextFor, onDeviceStateChanged } from "../deviceContexts.js";
import { httpFailure } from "../httpEndpoint.js";
import { mediaBodyOfBlob } from "../mediaBlob.js";
import { safeDownloadName, saveMediaBody } from "../attachmentDownload.js";
import { openAttachmentLightbox } from "../threadAttachmentLightbox.js";
import { entryRoute, TRACKER_TASK } from "../inbox.js";
import { previewOf } from "./previews.js";
import { libraryAssetOpener, libraryImage, readLegacyAsset, readLibraryMedia } from "./libraryAssets.js";
import { openRequestDialog } from "./requestDialog.js";

const unavailable = () => new Error("This project no longer lists that asset version.");

/**
 * `place` is `{ deviceId, projectId }`, `go(route)` navigates, `anchor()` is
 * what takes the focus back from the viewer or a request, and `project()` and `feed()` are
 * what a request is filed with.
 */
export function pageActions({ place, pageId, project, feed, go, anchor, isListed = () => true, signal: pageSignal }) {
  const saving = new Map();
  const active = new Set();

  async function reading(asset, version, work, viewerSignal) {
    const context = contextFor(place.deviceId);
    const session = context?.session;
    const owner = new AbortController();
    const signal = AbortSignal.any([owner.signal, ...[pageSignal, viewerSignal].filter(Boolean)]);
    const recheck = () => {
      const current = contextFor(place.deviceId);
      if (current !== context || current?.session !== session) owner.abort(httpFailure("scope_ended"));
      else if (!isListed(asset.id, version)) owner.abort(unavailable());
    };
    const assertCurrent = () => { recheck(); signal.throwIfAborted(); };
    active.add(recheck);
    const stopDevice = onDeviceStateChanged(recheck);
    const stop = () => {
      stopDevice();
      active.delete(recheck);
    };
    let watchingPlayback = false;
    try {
      assertCurrent();
      const result = await work({ signal, assertCurrent });
      assertCurrent();
      // The lightbox will make further range reads for a streamed video.
      watchingPlayback = Boolean(viewerSignal && result?.partial);
      if (watchingPlayback) signal.addEventListener("abort", stop, { once: true });
      return result;
    } finally {
      if (!watchingPlayback) stop();
    }
  }

  function save(asset, version) {
    return reading(asset, version, async (scope) => {
      const open = libraryAssetOpener(place, asset.id, version);
      const name = safeDownloadName(version.file_name);
      if (open) return saveAsset({ open, name, size: version.size, signal: scope.signal });
      const blob = await readLegacyAsset(place, asset.id, version, Infinity, scope);
      scope.assertCurrent();
      saveMediaBody(mediaBodyOfBlob(blob.slice(0, blob.size, "application/octet-stream")), name);
    });
  }

  function download({ asset, version }) {
    const key = `${asset.id}:${version.version}`;
    if (!saving.has(key)) saving.set(key, save(asset, version).finally(() => saving.delete(key)));
    return saving.get(key);
  }

  return {
    libraryChanged: () => active.forEach((recheck) => recheck()),
    preview: ({ asset, version }) => reading(asset, version, (scope) => previewOf(place, asset.id, version, scope)),
    open({ asset, version }) {
      const kind = libraryImage(version.mime) ? "image" : version.mime.startsWith("video/") && "video";
      if (!kind) throw new Error("Build can't show this kind of file. Download it instead.");
      openAttachmentLightbox([{
        trigger: anchor(), kind, name: version.file_name, path: `${asset.id}:${version.version}`, size: version.size,
        source: ({ signal } = {}) => reading(asset, version, (scope) => readLibraryMedia(place, asset.id, version, kind, scope), signal),
        download: () => download({ asset, version }),
      }], 0, { downloadable: true });
    },
    download,
    openTask({ version }) {
      if (!version.task) throw new Error("This version isn't linked to a task.");
      go(entryRoute({ kind: TRACKER_TASK, task_id: version.task.id, project_id: place.projectId,
        deviceId: place.deviceId, workspaces: feed().workspaces }));
    },
    request(about, asked) {
      const filedIn = project();
      if (!filedIn) throw new Error("This project isn't taking new tasks.");
      openRequestDialog({ project: filedIn, feed: feed(), pageId, about, asked, go, anchor });
    },
  };
}
