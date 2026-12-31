// A device's authorized file reads, and the names the bridge knows files by.

import { contextFor } from "./deviceContexts.js";

export { assetBytes } from "./assetRequests.js";

/** This device's asset reads, or null where its session cannot stream files:
 *  an older bridge, the desktop app's native connection, or WebRTC. */
export const assetStreams = (deviceId) => contextFor(deviceId)?.session?.assets ?? null;

/** Whether a connection is up that cannot stream files. With none up there is
 *  nothing to tell by yet. */
export const cannotStream = (deviceId) => Boolean(contextFor(deviceId)?.session) && !assetStreams(deviceId);

/** How to open the file `locator` names, or null without streams. */
export function assetOpener(deviceId, locator) {
  const assets = assetStreams(deviceId);
  return assets && ((how) => assets.open(locator, how));
}

export const fileAsset = (scope, path) => ({ kind: "file", ...scope, path });

export const taskAttachmentAsset = (taskId, path) => ({ kind: "task_attachment", task_id: taskId, path });

export const threadAttachmentAsset = ({ entityId, agentId, conversationId, threadId }, path) => ({
  kind: "thread_attachment", entity_id: entityId, path,
  ...(agentId && { agent_id: agentId, conversation_id: conversationId }),
  ...(threadId && { thread_id: threadId }),
});
