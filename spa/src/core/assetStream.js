// A device's authorized file reads, and the names the bridge knows files by.

import { contextFor } from "./deviceContexts.js";

export { assetBytes } from "./assetRequests.js";

/** This device's asset reads, or null where its session cannot stream files:
 *  an older bridge or desktop app, or an unbound WebRTC asset channel. */
export const assetStreams = (deviceId, locator) => {
  const assets = contextFor(deviceId)?.session?.assets;
  if (locator?.kind === "project_asset" && assets?.library !== true) return null;
  return assets ?? null;
};

/** Whether a connection is up that cannot stream files. With none up there is
 *  nothing to tell by yet. */
export const cannotStream = (deviceId, locator) => Boolean(contextFor(deviceId)?.session) && !assetStreams(deviceId, locator);

/** How to open the file `locator` names, or null without streams. */
export function assetOpener(deviceId, locator) {
  const assets = assetStreams(deviceId, locator);
  if (!assets) return null;
  const open = (how) => assets.open(locator, how);
  if (assets.nativeSave) open.save = (how) => assets.nativeSave(locator, how);
  return open;
}

export function fileAsset(scope, path) {
  const locator = { kind: "file", ...scope, path };
  // A workspace root's conversation hint is for Git and cache routing.
  if (locator.workspace_id && locator.source_id) delete locator.entity_id;
  return locator;
}

export const taskAttachmentAsset = (taskId, path) => ({ kind: "task_attachment", task_id: taskId, path });

export const threadAttachmentAsset = ({ entityId, agentId, conversationId, threadId }, path) => ({
  kind: "thread_attachment", entity_id: entityId, path,
  ...(agentId && { agent_id: agentId, conversation_id: conversationId }),
  ...(threadId && { thread_id: threadId }),
});

export const projectAsset = ({ projectId }, assetId, version) =>
  ({ kind: "project_asset", project_id: projectId, asset_id: assetId, version });
