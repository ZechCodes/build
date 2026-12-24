// What the app does when a page asks for it (#410): draws a preview, opens the
// viewer, saves a version, goes to its task, or starts a request about it.

import { mediaBodyOfBlob } from "../mediaBlob.js";
import { safeDownloadName, saveMediaBody } from "../attachmentDownload.js";
import { openAttachmentLightbox } from "../threadAttachmentLightbox.js";
import { entryRoute, TRACKER_TASK } from "../inbox.js";
import { previewOf } from "./previews.js";
import { readAsset } from "./records.js";
import { openRequestDialog } from "./requestDialog.js";

const VIEWED = ["image", "video"];

/**
 * `place` is `{ deviceId, projectId }`, `go(route)` navigates, `anchor()` is
 * what takes the focus back from the viewer or a request, and `project()` and `feed()` are
 * what a request is filed with.
 */
export function pageActions({ place, pageId, project, feed, go, anchor }) {
  const saving = new Map();
  const bodyOf = async (asset, version) => mediaBodyOfBlob(await readAsset(place, asset.id, version.version));

  async function save(asset, version) {
    saveMediaBody(await bodyOf(asset, version), safeDownloadName(version.file_name));
  }

  return {
    preview: ({ asset, version }) => previewOf(place, asset.id, version),
    open({ asset, version }) {
      const kind = VIEWED.find((it) => version.mime.startsWith(`${it}/`));
      if (!kind) throw new Error("Build can't show this kind of file. Download it instead.");
      openAttachmentLightbox([{
        trigger: anchor(), kind, name: version.file_name, path: `${asset.id}:${version.version}`,
        source: async () => ({ body: await bodyOf(asset, version) }),
      }], 0, { downloadable: true });
    },
    /** A second press while a version is on its way joins the first. */
    download({ asset, version }) {
      const key = `${asset.id}:${version.version}`;
      if (!saving.has(key)) saving.set(key, save(asset, version).finally(() => saving.delete(key)));
      return saving.get(key);
    },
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
