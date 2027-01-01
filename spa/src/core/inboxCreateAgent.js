// Making an agent from the inbox's create modal.
//
// An agent needs a conversation owner to stand on. The project's own owner
// takes it as a worker beside the pinned coordinator (`project_role`), an
// existing workspace's owner takes it as one more agent, and a new workspace is
// cut first, confirmed (core/inboxCreateWorkspace.js) and then treated as an
// existing one. Each owner is ensured with the
// same verb the rail ensures it with (core/agentRailContext.js), so an owner
// nobody has opened yet is minted rather than refused.
//
// The agent starts at the level the reader picked. A device without levels is
// sent none: `agent.add` carries no `made_by_agent`, so its bridge watches the
// new conversation for the user from creation.

import { normalizedAgentName } from "./agentName.js";
import { rememberCreatedAgent } from "./createdAgents.js";
import { levelParam } from "./levelField.js";
import { conversationRoute } from "./router.js";
import { AGENT_PLACEMENTS } from "./inboxCreateModel.js";
import { newWorkspaceRequest, requestedWorkspace } from "./inboxCreateWorkspace.js";
import { DYNAMIC_MODEL_UPDATE, dynamicCatalogAdvertised, isDynamicHarness } from "./dynamicModelCatalog.js";

const ownerOf = (answer, verb) => {
  const entityId = answer?.entity_id || answer?.run_id;
  if (!entityId) throw new Error(`${verb} did not return an entity id`);
  return entityId;
};

async function workspaceOwner(call, workspaceId) {
  const verb = "workspace.ensure_conversation";
  return { kind: "workspace", workspaceId, entityId: ownerOf(await call(verb, { workspace_id: workspaceId }), verb) };
}

/** How each placement finds (or makes) the owner the agent stands on. */
const OWNERS = Object.freeze({
  [AGENT_PLACEMENTS.project]: async ({ call, project, capabilities }) => {
    if (!capabilities?.agents?.projectWorkers) throw new Error("Update this device to use project workers.");
    const verb = "project.ensure_conversation";
    const entityId = ownerOf(await call(verb, { project_id: project.projectId }), verb);
    return { kind: "project", entityId, roleParams: { project_role: "worker" } };
  },
  [AGENT_PLACEMENTS.workspace]: ({ call, draft }) => workspaceOwner(call, draft.workspaceId),
  [AGENT_PLACEMENTS.newWorkspace]: async ({ call, project, draft, workspaceRequest, onWorkspaceCreated }) => {
    const { request, resumed } = workspaceRequest || { request: newWorkspaceRequest(project, draft) };
    const workspace = await requestedWorkspace({ call, project, request, resumed });
    await onWorkspaceCreated?.(workspace);
    return workspaceOwner(call, workspace.id);
  },
});

function requireSupportedAgentChoice(choice, capabilities) {
  if (isDynamicHarness(choice?.provider) && !dynamicCatalogAdvertised(capabilities)) {
    throw new Error(DYNAMIC_MODEL_UPDATE);
  }
}

/**
 * Create the agent the draft describes. Answers the agent and the route to its
 * conversation.
 *
 * `onWorkspaceCreated` hears about a workspace the moment it exists, so a
 * caller whose agent is then refused can retry on that workspace instead of
 * cutting another. It is waited for, so the workspace can be saved before the
 * agent is asked for. `workspaceRequest` is the saved request for a new
 * workspace, `resumed` when an earlier press sent it. `creationId` makes a retried `agent.add` answer the agent
 * the first one made.
 */
export async function createInboxAgent({ call, project, draft, capabilities, creationId, workspaceRequest = null, onWorkspaceCreated = null }) {
  requireSupportedAgentChoice(draft.agentParams, capabilities);
  const findOwner = OWNERS[draft.placement] || OWNERS[AGENT_PLACEMENTS.project];
  const owner = await findOwner({ call, project, draft, capabilities, workspaceRequest, onWorkspaceCreated });
  const name = normalizedAgentName(draft.name);
  const added = await call("agent.add", {
    entity_id: owner.entityId,
    creation_id: creationId,
    ...owner.roleParams,
    ...draft.agentParams,
    ...(name ? { name } : null),
    ...levelParam(project.deviceId, draft.level),
  });
  const agent = added?.agent;
  if (!agent?.id) throw Object.assign(new Error("agent.add did not return the created agent"), { uncertain: true });
  rememberCreatedAgent({ deviceId: project.deviceId, entityId: owner.entityId }, agent);
  const route = conversationRoute({
    kind: owner.kind, projectId: project.projectId, deviceId: project.deviceId,
    workspaceId: owner.workspaceId, agentId: agent.id,
  });
  return { agent, route };
}
