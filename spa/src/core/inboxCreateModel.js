// What the inbox's create modal offers, as a pure model.
//
// The modal makes an agent or a task in one project. Projects and workspaces
// are named account-wide (core/deviceKey.js): two machines both mint a
// `proj-1`, so a choice is the stamped `projectKey`, never the bare id.
//
// No DOM, no app imports beyond pure helpers.

import { projectIsArchived } from "./archivedProjectModel.js";
import { deviceTags } from "./inboxProjects.js";
import { workspaceDisplayName, workspaceRecoveryBlocked } from "./workspaceModel.js";

/** Where a new agent stands: the project itself (a worker beside its
 *  coordinator), an existing workspace, or a workspace made for it. */
export const AGENT_PLACEMENTS = Object.freeze({
  project: "project",
  workspace: "workspace",
  newWorkspace: "new_workspace",
});

export const emptyAgentDraft = () => ({
  placement: AGENT_PLACEMENTS.project,
  workspaceId: "",
  workspaceName: "",
  name: "",
});

/** Whether nothing has been chosen or typed in `draft`. */
export const isBlankAgentDraft = (draft) =>
  Object.entries(emptyAgentDraft()).every(([field, blank]) => (draft?.[field] || blank) === blank);

const byLabel = (left, right) =>
  left.label.localeCompare(right.label, undefined, { sensitivity: "base" }) || left.key?.localeCompare(right.key || "") || 0;

const projectIdOf = (project) => project.id || project.project_id || "";

/** Every project the inbox knows, once each, in name order. */
export function projectChoices(projects, devices = []) {
  const seen = new Map();
  for (const project of projects || []) {
    if (!project?.projectKey || projectIsArchived(project)) continue;
    seen.set(project.projectKey, project);
  }
  const visible = [...seen.values()];
  const tags = deviceTags(visible, devices);
  return visible.map(project => {
    const { clash, deviceName } = tags.get(project.projectKey);
    const projectId = projectIdOf(project);
    return {
      key: project.projectKey,
      deviceId: project.deviceId,
      projectId,
      label: (project.name || projectId) + (clash ? ` · ${deviceName || project.deviceId}` : ""),
    };
  }).sort(byLabel);
}

/** The project the modal opens on: the inbox's filter when it is listed, the
 *  only project when there is one, otherwise none — the reader picks. */
export function initialProjectKey(choices, projectKey) {
  if (projectKey && choices.some((choice) => choice.key === projectKey)) return projectKey;
  return choices.length === 1 ? choices[0].key : "";
}

/** Whether an agent can be started in a workspace at all. */
const takesAgents = (workspace) => workspace.status !== "finished" && !workspaceRecoveryBlocked(workspace);

/** The chosen project's workspaces that take agents, in name order. */
export function workspaceChoices(workspaces, projectKey) {
  if (!projectKey) return [];
  return (workspaces || [])
    .filter((workspace) => workspace?.projectKey === projectKey && takesAgents(workspace))
    .map((workspace) => ({
      id: workspace.workspace_id || workspace.id,
      label: workspace.label || workspaceDisplayName(workspace),
    }))
    .sort(byLabel);
}

/** Why each placement cannot be created yet, or "" when it can. */
const PLACEMENT_REFUSALS = Object.freeze({
  [AGENT_PLACEMENTS.project]: () => "",
  [AGENT_PLACEMENTS.workspace]: (draft) => (draft.workspaceId ? "" : "Choose a workspace."),
  [AGENT_PLACEMENTS.newWorkspace]: (draft) =>
    (String(draft.workspaceName || "").trim() ? "" : "A new workspace needs a name."),
});

/** What stops this agent draft from being created, or "". */
export function agentDraftRefusal(draft, projectKey) {
  if (!projectKey) return "Choose a project.";
  const refusal = PLACEMENT_REFUSALS[draft.placement] || PLACEMENT_REFUSALS[AGENT_PLACEMENTS.project];
  return refusal(draft);
}
