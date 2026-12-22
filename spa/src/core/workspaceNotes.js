// Whether a workspace takes notes from the Git pane, off the machine's own
// cached workspace list: the one record that says where each source is mounted
// and whether the workspace is held for recovery, when the bridge refuses every
// note sent from it.

import { readCached, subscribeCache } from "./localCache.js";
import { workspaceTakesNoNotesText } from "./text.js";
import { workspaceRecoveryBlocked } from "./workspaceModel.js";

const unavailableText = (workspace) => (workspaceRecoveryBlocked(workspace) ? workspaceTakesNoNotesText : "");

/** Follow one workspace's record. `onChange` runs when notes stop or start
 *  being taken. A pane over no workspace takes them always. */
export function watchWorkspaceNotes({ cacheScope, workspaceId, onChange }) {
  const address = (workspaceId && cacheScope?.address({ entityId: "", kind: "workspaces" })) || null;
  let unavailable = "";
  let disposed = false;

  const read = async () => {
    const workspaces = (address ? (await readCached(address))?.value : null) || [];
    const workspace = workspaces.find((each) => (each.id || each.workspace_id) === workspaceId) || null;
    const next = unavailableText(workspace);
    if (!disposed && next !== unavailable) {
      unavailable = next;
      onChange();
    }
    return workspace;
  };

  const unwatch = address ? subscribeCache(address, () => void read()) : null;
  if (address) void read();

  return {
    /** Why a note cannot be sent right now, or "" when it can. */
    unavailable: () => unavailable,

    /** The workspace a note is about to be sent from, read again now: the
     *  record may have moved since the button was painted. */
    async sendingWorkspace() {
      const workspace = await read();
      if (!workspace) throw new Error("Workspace source directory is unavailable");
      const refusal = unavailableText(workspace);
      if (refusal) throw new Error(refusal);
      return workspace;
    },

    dispose() {
      disposed = true;
      unwatch?.();
    },
  };
}
