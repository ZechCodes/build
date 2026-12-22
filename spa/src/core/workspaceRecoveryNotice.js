// What stands over a workspace the bridge is holding for manual recovery.
//
// No call the app can make puts such a workspace back: the bridge kept its
// files and refuses every change to it. So the notice says what happened, where
// on that machine the files are, and opens the one thing that still works here,
// reading them. It paints from the workspace's cached record alone, and goes
// when the record stops saying so.

import { esc, workspaceRecoveryReason, workspaceRecoveryText } from "./text.js";
import { workspaceRecoveryBlocked } from "./workspaceModel.js";

const keptAtHtml = (root) => (root ? ` They are at <code>${esc(root)}</code> on this workspace's machine.` : "");

const noticeHtml = (workspace) => `<p><strong>${workspaceRecoveryText}.</strong> ${esc(workspaceRecoveryReason)}${keptAtHtml(workspace.root)}
    Copy out what you need, then carry on in a new workspace.</p>
  <button class="btn mini" type="button" data-recovery-files>Open files</button>`;

/** Stand the notice just before `anchor`, repaint it, or take it away, as the
 *  record says. `onOpenFiles` is the notice's one action. */
export function paintWorkspaceRecovery(anchor, workspace, { onOpenFiles }) {
  const standing = anchor.parentElement.querySelector(":scope > .workspace-recovery");
  if (!workspaceRecoveryBlocked(workspace)) {
    standing?.remove();
    return;
  }
  const root = workspace.root || "";
  // A board push repeats the record; the keyboard may be standing on the button.
  if (standing?.dataset.root === root) return;
  const notice = standing || anchor.insertAdjacentElement("beforebegin", document.createElement("div"));
  notice.className = "workspace-recovery";
  notice.setAttribute("role", "status");
  notice.dataset.root = root;
  notice.innerHTML = noticeHtml(workspace);
  notice.querySelector("[data-recovery-files]").onclick = onOpenFiles;
}
