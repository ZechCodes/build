// Connect the cache-rendered Files affordances to device-owned upload state.
import { contextFor } from "./deviceContexts.js";
import { deleteCached, subscribeCache } from "./localCache.js";
import { readFileUploadSupport, fileUploadSupportAddress } from "./fileUploadSupport.js";
import { fileUploadRpc } from "./fileUploadRpc.js";
import { uploadsFor } from "./fileUploads.js";
import { mountFileUploadTray } from "./fileUploadTray.js";
import { mountFilesUploadActions } from "./filesUploadActions.js";

const sameScope = (left, right) => Object.keys(left).length === Object.keys(right).length
  && Object.entries(left).every(([key, value]) => right[key] === value);

export function mountFilesUploads({ readOnly, treeEl, viewerEl, roots, keyOf, tree, callRpc, deviceId, listingAddress, onOpen = () => {} }) {
  let disposed = false;
  const refreshed = new Set();
  const observedActive = new Set();
  const rpc = fileUploadRpc(contextFor(deviceId), callRpc);
  const uploads = uploadsFor(deviceId, { callRpc: rpc });
  // Ignore-file writes need their own invalidation: a files push is not
  // guaranteed. Deleting the held parent also keeps the next mount fresh when
  // a folder creation answers after this view has gone away.
  const invalidate = async (root, parent) => {
    const address = listingAddress(root, parent);
    if (address) await deleteCached([address]);
  };
  const refresh = async (root, parent, path, kind = "folder") => {
    await invalidate(root, parent);
    if (disposed) return;
    const current = roots.find((candidate) => candidate.id === root.id && sameScope(candidate.scope, root.scope));
    if (!current) return;
    await tree.reveal(keyOf(current, path));
    if (disposed) return;
    tree.relist([parent], root.id);
    if (kind === "file") onOpen(keyOf(current, path));
  };
  const actions = mountFilesUploadActions(treeEl, {
    readOnly, roots, capabilities: { uploads: false, createDirectory: false, createFile: false }, uploads, callRpc: rpc, deviceId,
    onCreated: (root, parent, path, kind) => void refresh(root, parent, path, kind),
    onFinished: ({ rootId, scope, parent }) => invalidate({ id: rootId, scope }, parent),
  });
  const readSupport = async () => {
    const support = await readFileUploadSupport(deviceId);
    if (!disposed) { actions.setCapabilities(support); stopTray.setCapabilities(support); }
  };
  const stopSupport = deviceId ? subscribeCache(fileUploadSupportAddress(deviceId), () => void readSupport()) : () => {};
  void readSupport();
  // The device owns transfers across page changes. A tray belongs only to
  // the roots on this page, including the history kept in its folded body.
  const uploadRoot = item => roots.find(root => root.id === item.rootId && sameScope(root.scope, item.scope));
  const onUploads = ({ active, recent }) => {
    active.forEach((item) => observedActive.add(item.id));
    for (const item of recent) {
      const completed = `${item.id}:${item.finishedAt}`;
      if (!observedActive.has(item.id) || item.status !== "finished" || refreshed.has(completed)) continue;
      const root = uploadRoot(item);
      if (!root) continue;
      refreshed.add(completed);
      void refresh(root, item.parent, item.path);
    }
  };
  const stopUploads = uploads.subscribe(onUploads);
  onUploads(uploads.snapshot());
  const stopTray = mountFileUploadTray(viewerEl, { uploads, include: uploadRoot, capabilities: { uploads: false } });
  return {
    refreshReadOnly: () => actions.refreshReadOnly(),
    dispose() { disposed = true; stopSupport(); stopUploads(); stopTray(); actions.dispose(); },
  };
}
