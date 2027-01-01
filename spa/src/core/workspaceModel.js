import { workspaceFailedText, workspaceRecoveryText } from "./text.js";

export function directoryId(directory) {
  return directory?.source_id || directory?.id || null;
}

export function selectedDirectory(workspace, sourceId) {
  const directories = workspace?.directories || [];
  return directories.find((entry) => directoryId(entry) === sourceId) || directories[0] || null;
}

/** The source directories mounted into a workspace, in its own order — the
 * rows its Files roots and its Changes tabs are drawn from. `source_id` is
 * the stable route identity; `id` is the concrete workspace-directory record
 * and remains available for RPCs that need it. */
export function workspaceDirectoryModel(workspace, sourceId = null) {
  return ((workspace && workspace.directories) || []).map((directory) => ({
    ...directory,
    sourceId: directory.source_id || directory.id,
    label: directory.name || directory.mount || directory.source_id || directory.id,
    current: (directory.source_id || directory.id) === sourceId,
  }));
}

/** Which tab a link into a workspace lands on for a directory: Changes where
 * it has a repository, Files where it has none. A directory with no repository
 * can still stand on Changes, which offers to initialize one there (#174); this
 * is only where a link that names no tab of its own lands. */
export const directoryTab = (directory, wanted = "changes") =>
  directory?.is_git === false ? "files" : wanted || "changes";

/** The last segment of a checkout's path — the folder the bridge made for it.
 *  Trailing separators are dropped first, so a root recorded with one still
 *  names its own folder rather than nothing. */
const folderOf = (root) => String(root || "").replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "";

/**
 * What a workspace is called, everywhere the account reads one: the name whoever
 * made it typed.
 *
 * That name is user-facing text the bridge keeps byte for byte, while the
 * checkout's folder and its branch are bounded, portable slugs DERIVED from it —
 * "Bridge wire interface" lives in `bridge-wire-interface/` on
 * `build/bridge-wire-interface`. None of those derivatives is the workspace's
 * name, and a surface that shows one is showing the reader the machinery instead
 * of what they called their work. So the rail's rows, their tooltips, the
 * project blocks and the toolbar's switcher all ask here.
 *
 * An empty name is a name — the user cleared it, and the row says what they
 * said — which is why the name is taken whenever the record HAS one. Only a
 * workspace no bridge ever named (an older bridge, an adopted checkout) falls
 * back, and it falls back to its folder rather than to the whole path: a row is
 * one line, and a path is not a name.
 */
export const workspaceDisplayName = (workspace, fallback = "Workspace") =>
  workspace?.name ?? (folderOf(workspace?.root) || fallback);

/** Why a workspace failed, as its bridge told it: the checkout is one build per
 * directory, and the first directory that could not be made carries the
 * message. Empty when the bridge said nothing — a failure is still a failure. */
const workspaceFailure = (workspace) =>
  (workspace?.directories || []).map((directory) => directory.error).find(Boolean) || "";

/** The states that stand in the way of the work, each in its own wording
 * (core/text.js). Such a workspace has nothing else to say for itself: a work
 * summary beside one of these would read as if the work were reachable. */
const TROUBLE_TEXT = new Map([
  ["suspending", () => "Suspending…"],
  ["suspended", () => "Suspended"],
  ["resuming", () => "Resuming…"],
  ["failed", (workspace) => workspaceFailedText(workspaceFailure(workspace))],
  ["recovery_blocked", () => workspaceRecoveryText],
]);

/** What went wrong with a workspace, or "" where nothing did. */
export const workspaceTroubleText = (workspace) => TROUBLE_TEXT.get(workspace?.status)?.(workspace) || "";

/** Whether the bridge is holding this workspace's files aside for somebody to
 * recover by hand. Its files can be read, and the bridge refuses every change
 * to the workspace itself: rename, lock, directories, review, Retry, Done and
 * delete. */
export const workspaceRecoveryBlocked = (workspace) => workspace?.status === "recovery_blocked";

/** Whether an agent can be started in a workspace at all. */
export const workspaceSuspending = (workspace) =>
  ["suspending", "suspended", "resuming"].includes(workspace?.status);

export const workspaceCheckoutUnavailable = (workspace) =>
  workspaceRecoveryBlocked(workspace) || workspaceSuspending(workspace);

export const workspaceTakesAgents = (workspace) =>
  workspace.status !== "finished" && !workspaceCheckoutUnavailable(workspace);

/** Agent destinations in a single project, in name order. */
export function workspaceChoices(workspaces) {
  // The feed comes first. A just-created workspace from a draft only fills
  // a gap until the feed knows its name and whether it still takes agents.
  const byId = new Map();
  for (const workspace of workspaces || []) {
    const id = workspace.workspace_id || workspace.id;
    if (!byId.has(id)) byId.set(id, workspace);
  }
  return [...byId]
    .filter(([, workspace]) => workspaceTakesAgents(workspace))
    .map(([id, workspace]) => ({ id, label: workspace.label || workspaceDisplayName(workspace) }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}

/** What a workspace's state says wherever it is listed — the rail's rows and
 * the toolbar's switcher. The bridge's own word for a state that is going
 * well; for one that is not, the one wording above, so the two lists never
 * disagree about the same workspace. */
export const workspaceStatusText = (workspace) =>
  workspaceTroubleText(workspace) || workspace?.status || "";

/** Whether an old synthetic workspace stands on the project's source checkout.
 * Original sources are a shared place to work on the project workspace; they
 * are not a named child. Modern `workspace.list` omits this synthetic row. An
 * older bridge may still report it as `legacy-<project>`, so child lists exclude
 * it by its root. The caller supplies the project record for this comparison. */
export const standsOnProjectCheckout = (workspace, project) =>
  !!workspace?.root && !!project?.path && workspace.root === project.path;

export function workspaceScope(workspaceId, sourceId, workspace = null) {
  if (!workspaceId || !sourceId) return null;
  const scope = { workspace_id: workspaceId, source_id: sourceId };
  const entityId = ownGitEntity(workspace, sourceId);
  if (entityId) scope.entity_id = entityId;
  return scope;
}

/** The entity a directory's git is filed under, or null. The workspace's own
 *  git directory — the first git one — is the checkout its conversation's run
 *  stands on, so a pane over it files its git under that entity
 *  (core/directoryScope.js). Every other directory keeps a namespace of its own. */
function ownGitEntity(workspace, sourceId) {
  const own = (workspace?.directories || []).find((directory) => directory.is_git);
  if (!own || !workspace?.entity_id) return null;
  return own.source_id === sourceId || own.id === sourceId ? workspace.entity_id : null;
}

/** The legacy active run whose checkout is this adopted workspace. Paths are
 * daemon-owned canonical strings; matching both project and root avoids branch
 * aliases and same-named checkouts — and the match is narrowed to the machine
 * the workspace is on, because a path on one machine says nothing about the
 * same path on another. */
export function workspaceRun(workspace, items = []) {
  if (!workspace?.root) return null;
  const terminal = new Set(["merged", "abandoned", "archived", "done", "finished"]);
  const matches = items.filter((item) =>
    item.kind === "branch"
      && item.deviceId === workspace.deviceId
      && item.project_id === workspace.project_id
      && item.run_id
      && item.worktree_path === workspace.root
      && !terminal.has(item.state)
      && !terminal.has(item.status),
  );
  return matches.length === 1 ? matches[0] : null;
}

export function refLabel(current) {
  if (!current) return "Select ref";
  return current.kind === "detached" ? `Detached at ${current.commit || "unknown"}` : current.name || "Select ref";
}
