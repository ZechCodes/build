// The attachment tiles of one task, on its page and in its chat: what is known
// about their bytes, where the bytes come from, and when a picture that is
// waiting for the computer is asked for again.

import { assetOpener, taskAttachmentAsset } from "./assetStream.js";
import { createAttachmentStates } from "./attachmentStates.js";
import { deviceWatch } from "./deviceReconnect.js";
import { createTaskAttachmentBodies } from "./taskAttachmentBodies.js";
import { wireAttachmentTiles } from "./threadAttachments.js";
import { createReadRetry, isTransientTransportError } from "./transientRead.js";

/**
 * `root()` answers the element the tiles are under. `stateOf` goes to every
 * render that draws one, `wire()` runs after a paint that changed any, and
 * `reachable()` says that the computer has just answered something else.
 */
export function createTaskAttachmentTiles({ deviceId, taskId, call, root, keepPlace, watch = deviceWatch(deviceId) }) {
  let live = true;
  const states = { ...createAttachmentStates(), ownerId: `task:${taskId}`, active: () => live };
  const bodies = createTaskAttachmentBodies({ deviceId, taskId, call });

  const reconnect = createReadRetry({ watch, hasContent: () => true, retry: () => reachable() });

  const load = async (path, how) => {
    try {
      return { ...await bodies.load(path, how), onBlob: () => void bodies.forget(path) };
    } catch (error) {
      if (live && isTransientTransportError(error)) reconnect.failed(error);
      throw error;
    }
  };

  const openerFor = (path) => assetOpener(deviceId, taskAttachmentAsset(taskId, path));

  const wire = () => {
    if (live) wireAttachmentTiles(root(), load, states, { keepPlace, openerFor });
  };

  function reachable() {
    if (states.retryDeferredAttachments().length) wire();
  }

  return {
    stateOf: states.tileState,
    wire,
    reachable,
    dispose() {
      live = false;
      reconnect.dispose();
      states.disposeAttachments();
      bodies.dispose();
    },
  };
}
